"use server";

import prisma, { ensureSchemaColumns } from "@/lib/prisma";
import { revalidatePath } from "next/cache";
import { getSession } from "@/app/auth-actions";
import { logger } from "@/lib/logger";
import { getUserCache, setUserCache, clearUserCache } from "@/lib/prewarm";

function safeRevalidatePath(path: string) {
    try {
        revalidatePath(path);
    } catch {
        // Ignored when outside Next.js request/render lifecycle (e.g. tests or background jobs)
    }
}
import {
    getTmdbTrending,
    getTmdbPopularMovies,
    getTmdbPopularTv,
    getTmdbUpcomingMovies,
    getTmdbUpcomingTv,
    getTmdbTopRatedMovies,
    getTmdbTopRatedTv,
    getTmdbNowPlayingMovies,
    getDisneyTrending,
    getNetflixTrending,
    searchTmdbMulti,
    searchTmdbMovie,
    searchTmdbTv,
    rankMediaByDownloadLikelihood,
    getTmdbMovieDetailsFull,
    getTmdbTvDetailsFull,
    getTmdbTvSeasonDetails,
    getTmdbKidsTrending,
    getTmdbKidsPopular,
    getTmdbDisneyPixar,
    getTmdbKidsTopRated,
    isAdultOrMatureRating,
    isKidsSafeRating,
    isNc17OrDisallowedRating,
    containsAdultWords,
    filterKidsSafeMedia,
    filterKidsSearchMedia,
    filterAllowedMedia,
    TmdbMediaItem,
    TmdbMediaDetail,
    TmdbEpisodeInfo
} from "@/lib/curation/tmdb";
import {
    checkMediaAvailability,
    batchCheckMediaAvailability,
    MediaAvailabilityStatus,
    getPlexLibraryGuidIndex
} from "@/lib/seerr/availability";
import {
    getArrMediaMonitoringDetails,
    ArrMediaMonitoringDetails
} from "@/lib/seerr/arr-monitoring";
import { dispatchMediaRequest } from "@/lib/seerr/dispatch";
import { getEnabledArrInstancesInternal, arrApiGet, arrApiPost, arrApiPut } from "@/lib/arr-client";
import { getArrProfilesAndFolders } from "@/app/arr-actions";
import { notifyMediaRequestEvent, sendTestSeerrDiscordWebhook } from "@/lib/seerr/notifications";
import {
    getOrFetchMediaCache,
    setMediaCache,
    getMediaCache,
    clearMediaCache,
    TTL_DISCOVER_HOME,
    STALE_DISCOVER_HOME,
    TTL_DISCOVER_MEDIA,
    STALE_DISCOVER_MEDIA,
    TTL_MEDIA_DETAILS,
    STALE_MEDIA_DETAILS,
    TTL_MEDIA_SEARCH,
    STALE_MEDIA_SEARCH,
    prewarmDiscoverCachesInternal,
    pruneExpiredDiskMediaCache
} from "@/lib/seerr/media-cache";
import { isDirectExternalServerActionCall } from "@/lib/internal-context";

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
                if (role !== "ADMIN" && (status === "PENDING" || status === "REJECTED" || status === "SUSPENDED" || status === "EXPIRED")) {
                    throw new Error("Unauthorized: Account is inactive or pending approval.");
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
    if (role !== "ADMIN" && (status === "PENDING" || status === "REJECTED" || status === "SUSPENDED" || status === "EXPIRED")) {
        throw new Error("Unauthorized: Account is inactive or pending approval.");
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
    if (session.role !== "ADMIN" && session.role !== "SUPER_USER") {
        throw new Error("Unauthorized. Admin privileges required.");
    }
    return session;
}

interface CacheEntry<T> {
    data: T;
    timestamp: number;
}

const discoverHomeCache = new Map<string, CacheEntry<{ heroItem: TmdbMediaItem | null; sections: any[] }>>();
const DISCOVER_HOME_CACHE_TTL = 5 * 60 * 1000; // 5 minutes

const discoverMediaCache = new Map<string, CacheEntry<TmdbMediaItem[]>>();
const DISCOVER_MEDIA_CACHE_TTL = 5 * 60 * 1000; // 5 minutes

const mediaSearchCache = new Map<string, CacheEntry<TmdbMediaItem[]>>();
const MEDIA_SEARCH_CACHE_TTL = 5 * 60 * 1000; // 5 minutes

const mediaDetailsCache = new Map<string, CacheEntry<TmdbMediaDetail>>();
const MEDIA_DETAILS_CACHE_TTL = 10 * 60 * 1000; // 10 minutes

let lastReconcileTime = 0;
const RECONCILE_THROTTLE_MS = 30_000; // 30 seconds throttle to prevent redundant DB sweeps

const inFlightMediaRequests = new Set<string>();

function resolveMediaRequestAutoApprove(params: {
    isAdmin: boolean;
    isTrial: boolean;
    isKids: boolean;
    mediaType: "movie" | "tv";
    contentRating?: string;
    user: { autoApproveMovies?: boolean; autoApproveTv?: boolean };
    settings: {
        seerrKidsAutoApprovePg?: boolean | null;
        seerrKidsRequireApprovalPg13?: boolean | null;
        seerrTrialAutoApprove?: boolean | null;
        seerrFullAutoApprove?: boolean | null;
        seerrAutoApproveAll?: boolean | null;
    } | null;
}): boolean {
    const { isAdmin, isTrial, isKids, mediaType, contentRating, user, settings } = params;
    if (isAdmin) return true;
    if (isKids) {
        if (isKidsSafeRating(contentRating)) {
            return settings?.seerrKidsAutoApprovePg ?? true;
        }
        return !(settings?.seerrKidsRequireApprovalPg13 ?? true);
    }
    if (isTrial) {
        return settings?.seerrTrialAutoApprove ?? false;
    }
    let autoApprove = settings?.seerrFullAutoApprove ?? (settings?.seerrAutoApproveAll ?? true);
    if (mediaType === "movie" && user.autoApproveMovies !== undefined) {
        autoApprove = user.autoApproveMovies;
    }
    if (mediaType === "tv" && user.autoApproveTv !== undefined) {
        autoApprove = user.autoApproveTv;
    }
    return autoApprove;
}

interface DiscoverHomeData {
    heroItem: TmdbMediaItem | null;
    sections: any[];
    popularMoviesList: TmdbMediaItem[];
    popularTvList: TmdbMediaItem[];
    trendingMoviesList: TmdbMediaItem[];
    trendingTvList: TmdbMediaItem[];
}

/**
 * Loads Discovery Home with Hero spotlight and multiple curated carousels
 * Supports "main" (General / Adult) and "kids" (Family / Child-friendly) sections
 */
export async function getDiscoverHomeAction(section: "main" | "kids" = "main") {
    try {
        await verifyAuth();
        const isKids = section === "kids";
        const homeData = await getOrFetchMediaCache<DiscoverHomeData>(
            `discover:home:${section}`,
            async () => {
                let popularMoviesList: TmdbMediaItem[] = [];
                let popularTvList: TmdbMediaItem[] = [];
                let trendingMoviesList: TmdbMediaItem[] = [];
                let trendingTvList: TmdbMediaItem[] = [];
                let heroItem: TmdbMediaItem | null = null;
                let sections: any[] = [];

                if (isKids) {
                    const [
                        kidsTrendingMovies,
                        kidsTrendingTv,
                        disneyPixar,
                        popularKidsTv,
                        popularKidsMovies,
                        topRatedFamily
                    ] = await Promise.all([
                        getTmdbKidsTrending("movie", 1).catch(() => []),
                        getTmdbKidsTrending("tv", 1).catch(() => []),
                        getTmdbDisneyPixar(1).catch(() => []),
                        getTmdbKidsPopular("tv", 1).catch(() => []),
                        getTmdbKidsPopular("movie", 1).catch(() => []),
                        getTmdbKidsTopRated("movie", 1).catch(() => [])
                    ]);

                    popularMoviesList = popularKidsMovies;
                    popularTvList = popularKidsTv;
                    trendingMoviesList = kidsTrendingMovies;
                    trendingTvList = kidsTrendingTv;

                    // Select top trending kids movie or show for hero spotlight
                    const heroCandidates = [...kidsTrendingMovies, ...kidsTrendingTv, ...disneyPixar].filter(item => Boolean(item.backdropPath && item.overview));
                    heroItem = heroCandidates.length > 0 ? heroCandidates[0] : (kidsTrendingMovies[0] || null);

                    sections = [
                        { id: "kids-trending-movies", title: "Trending Family & Kids", icon: "Flame", mediaType: "movie", items: kidsTrendingMovies },
                        { id: "disney-pixar", title: "Disney & Pixar Hits", icon: "Sparkles", mediaType: "movie", items: disneyPixar },
                        { id: "kids-trending-tv", title: "Popular Kids Shows", icon: "Tv", mediaType: "tv", items: kidsTrendingTv },
                        { id: "popular-kids-tv", title: "Family Favorites Series", icon: "TrendingUp", mediaType: "tv", items: popularKidsTv },
                        { id: "top-rated-family", title: "Top Rated Family Movies", icon: "Star", mediaType: "movie", items: topRatedFamily }
                    ];
                } else {
                    // Default: Main Discovery
                    const [
                        trendingMovies,
                        trendingTv,
                        upcomingMovies,
                        popularTv,
                        popularMovies,
                        topRatedMovies
                    ] = await Promise.all([
                        getTmdbTrending("movie", "week", 1).catch(() => []),
                        getTmdbTrending("tv", "week", 1).catch(() => []),
                        getTmdbUpcomingMovies().catch(() => []),
                        getTmdbPopularTv(1).catch(() => []),
                        getTmdbPopularMovies(1).catch(() => []),
                        getTmdbTopRatedMovies(1).catch(() => [])
                    ]);

                    popularMoviesList = popularMovies;
                    popularTvList = popularTv;
                    trendingMoviesList = trendingMovies;
                    trendingTvList = trendingTv;

                    // Select top trending movie or show for hero spotlight
                    const heroCandidates = [...trendingMovies, ...trendingTv].filter(item => Boolean(item.backdropPath && item.overview));
                    heroItem = heroCandidates.length > 0 ? heroCandidates[0] : (trendingMovies[0] || null);

                    sections = [
                        { id: "trending-movies", title: "Trending Movies", icon: "Flame", mediaType: "movie", items: trendingMovies },
                        { id: "trending-tv", title: "Trending TV Shows", icon: "TrendingUp", mediaType: "tv", items: trendingTv },
                        { id: "upcoming-movies", title: "Upcoming & In Theaters", icon: "Calendar", mediaType: "movie", items: upcomingMovies },
                        { id: "popular-tv", title: "Popular Series", icon: "Tv", mediaType: "tv", items: popularTv },
                        { id: "top-movies", title: "Top Rated Movies", icon: "Star", mediaType: "movie", items: topRatedMovies }
                    ];
                }

                return {
                    heroItem,
                    sections,
                    popularMoviesList,
                    popularTvList,
                    trendingMoviesList,
                    trendingTvList
                };
            },
            { ttlMs: TTL_DISCOVER_HOME, staleTtlMs: STALE_DISCOVER_HOME }
        );

        const heroItem = homeData.heroItem;
        const sections = homeData.sections;

        // Prime memory maps and persistent disk caches so tabs (Movies & TV) load in 0ms
        discoverMediaCache.set(`popular:movie:1:${isKids}`, { data: homeData.popularMoviesList, timestamp: Date.now() });
        discoverMediaCache.set(`popular:tv:1:${isKids}`, { data: homeData.popularTvList, timestamp: Date.now() });
        discoverMediaCache.set(`trending:movie:1:${isKids}`, { data: homeData.trendingMoviesList, timestamp: Date.now() });
        discoverMediaCache.set(`trending:tv:1:${isKids}`, { data: homeData.trendingTvList, timestamp: Date.now() });

        setMediaCache(`discover:media:popular:movie:1:${isKids}`, homeData.popularMoviesList, { ttlMs: TTL_DISCOVER_MEDIA, staleTtlMs: STALE_DISCOVER_MEDIA }).catch(() => {});
        setMediaCache(`discover:media:popular:tv:1:${isKids}`, homeData.popularTvList, { ttlMs: TTL_DISCOVER_MEDIA, staleTtlMs: STALE_DISCOVER_MEDIA }).catch(() => {});
        setMediaCache(`discover:media:trending:movie:1:${isKids}`, homeData.trendingMoviesList, { ttlMs: TTL_DISCOVER_MEDIA, staleTtlMs: STALE_DISCOVER_MEDIA }).catch(() => {});
        setMediaCache(`discover:media:trending:tv:1:${isKids}`, homeData.trendingTvList, { ttlMs: TTL_DISCOVER_MEDIA, staleTtlMs: STALE_DISCOVER_MEDIA }).catch(() => {});

        discoverHomeCache.set(section, {
            data: { heroItem, sections },
            timestamp: Date.now()
        });

        // Collect all media items for batch availability check (real-time against local library & Arr)
        const allItems = [
            ...(heroItem ? [heroItem] : []),
            ...sections.flatMap(s => s.items),
            ...(homeData.popularMoviesList || [])
        ];

        const availabilityMap = await batchCheckMediaAvailability(allItems, isKids);

        return {
            success: true,
            section,
            heroItem,
            sections,
            availabilityMap
        };
    } catch (e: any) {
        logger.addLog("ERROR", "SEERR", `getDiscoverHomeAction error: ${e.message}`);
        return { success: false, error: e.message };
    }
}

/**
 * Discover by category & media type (with pagination support)
 */
export async function getDiscoverMediaAction(
    category: "trending" | "popular" | "upcoming" | "top_rated" | "in_theaters" | "disney" | "netflix",
    mediaType: "movie" | "tv" | "all" = "all",
    page = 1,
    isKids = false
) {
    try {
        await verifyAuth();
        const cacheKey = `${category}:${mediaType}:${page}:${Boolean(isKids)}`;
        const cached = discoverMediaCache.get(cacheKey);
        let items: TmdbMediaItem[] = [];

        if (cached && Date.now() - cached.timestamp < DISCOVER_MEDIA_CACHE_TTL) {
            items = cached.data;
        } else {
            items = await getOrFetchMediaCache<TmdbMediaItem[]>(
                `discover:media:${cacheKey}`,
                async () => {
                    let fetchedItems: TmdbMediaItem[] = [];
                    if (isKids) {
                        if (category === "trending") {
                            fetchedItems = await getTmdbKidsTrending(mediaType, page);
                        } else if (category === "popular") {
                            fetchedItems = await getTmdbKidsPopular(mediaType === "tv" ? "tv" : "movie", page);
                        } else if (category === "upcoming") {
                            fetchedItems = await getTmdbDisneyPixar(page);
                        } else if (category === "top_rated") {
                            fetchedItems = await getTmdbKidsTopRated(mediaType === "tv" ? "tv" : "movie", page);
                        } else if (category === "in_theaters") {
                            const nowPlaying = await getTmdbNowPlayingMovies();
                            fetchedItems = filterKidsSafeMedia(nowPlaying);
                        } else if (category === "disney") {
                            fetchedItems = await getDisneyTrending(true, page, mediaType === "all" ? "both" : mediaType);
                        } else if (category === "netflix") {
                            fetchedItems = await getNetflixTrending(true, page, mediaType === "all" ? "both" : mediaType);
                        }
                        return filterKidsSafeMedia(fetchedItems);
                    } else {
                        if (category === "trending") {
                            fetchedItems = await getTmdbTrending(mediaType, "week", page);
                        } else if (category === "popular") {
                            if (mediaType === "tv") fetchedItems = await getTmdbPopularTv(page);
                            else fetchedItems = await getTmdbPopularMovies(page);
                        } else if (category === "upcoming") {
                            if (mediaType === "tv") fetchedItems = await getTmdbUpcomingTv(page);
                            else fetchedItems = await getTmdbUpcomingMovies();
                        } else if (category === "top_rated") {
                            if (mediaType === "tv") fetchedItems = await getTmdbTopRatedTv(page);
                            else fetchedItems = await getTmdbTopRatedMovies(page);
                        } else if (category === "in_theaters") {
                            fetchedItems = await getTmdbNowPlayingMovies();
                        } else if (category === "disney") {
                            fetchedItems = await getDisneyTrending(false, page, mediaType === "all" ? "both" : mediaType);
                        } else if (category === "netflix") {
                            fetchedItems = await getNetflixTrending(false, page, mediaType === "all" ? "both" : mediaType);
                        }
                        return fetchedItems;
                    }
                },
                { ttlMs: TTL_DISCOVER_MEDIA, staleTtlMs: STALE_DISCOVER_MEDIA }
            );

            discoverMediaCache.set(cacheKey, {
                data: items,
                timestamp: Date.now()
            });
        }

        const availabilityMap = await batchCheckMediaAvailability(items, Boolean(isKids));

        return {
            success: true,
            items,
            page,
            availabilityMap
        };
    } catch (e: any) {
        return { success: false, error: e.message };
    }
}

/**
 * Search across Movies & TV Shows with instant availability lookup
 * Supports filtering out mature ratings in Kids mode
 */
export async function searchMediaAction(
    query: string,
    page = 1,
    isKids = false,
    mediaType: "all" | "movie" | "tv" = "all"
) {
    try {
        await verifyAuth();
        if (!query || !query.trim()) {
            return { success: true, items: [], availabilityMap: {} };
        }

        const cleanQuery = query.trim();
        if (isKids && containsAdultWords(cleanQuery)) {
            return { success: true, items: [], availabilityMap: {} };
        }

        const cacheKey = `v2:${mediaType || "multi"}:${cleanQuery.toLowerCase()}:${page}:${Boolean(isKids)}`;
        const cached = mediaSearchCache.get(cacheKey);
        let items: TmdbMediaItem[] = [];

        if (cached && Date.now() - cached.timestamp < MEDIA_SEARCH_CACHE_TTL) {
            items = cached.data;
        } else {
            items = await getOrFetchMediaCache<TmdbMediaItem[]>(
                `search:${cacheKey}`,
                async () => {
                    if (mediaType === "movie") {
                        return await searchTmdbMovie(cleanQuery, undefined, page, Boolean(isKids));
                    } else if (mediaType === "tv") {
                        return await searchTmdbTv(cleanQuery, undefined, page, Boolean(isKids));
                    } else {
                        let results = await searchTmdbMulti(cleanQuery, page);
                        if (isKids) {
                            results = filterKidsSearchMedia(results);
                        }
                        return results;
                    }
                },
                { ttlMs: TTL_MEDIA_SEARCH, staleTtlMs: STALE_MEDIA_SEARCH }
            );
            mediaSearchCache.set(cacheKey, {
                data: items,
                timestamp: Date.now()
            });
        }

        const availabilityMap = await batchCheckMediaAvailability(items, Boolean(isKids));

        return {
            success: true,
            items,
            availabilityMap
        };
    } catch (e: any) {
        return { success: false, error: e.message };
    }
}

/**
 * Fetch detailed metadata, cast, videos, and availability for a single Movie or TV Show
 */
export async function getMediaDetailsAction(tmdbId: number, mediaType: "movie" | "tv", isKids = false) {
    try {
        await verifyAuth();
        const cacheKey = `${mediaType}:${tmdbId}`;
        const cached = mediaDetailsCache.get(cacheKey);
        let details: TmdbMediaDetail | null = null;

        if (cached && Date.now() - cached.timestamp < MEDIA_DETAILS_CACHE_TTL) {
            details = cached.data;
        } else {
            details = await getOrFetchMediaCache<TmdbMediaDetail | null>(
                `details:${cacheKey}`,
                async () => {
                    if (mediaType === "movie") {
                        return await getTmdbMovieDetailsFull(tmdbId);
                    } else {
                        return await getTmdbTvDetailsFull(tmdbId);
                    }
                },
                { ttlMs: TTL_MEDIA_DETAILS, staleTtlMs: STALE_MEDIA_DETAILS }
            );
            if (details) {
                mediaDetailsCache.set(cacheKey, {
                    data: details,
                    timestamp: Date.now()
                });
            }
        }

        if (!details) {
            return { success: false, error: "Media details not found on TMDb" };
        }

        if (details.certification && isNc17OrDisallowedRating(details.certification)) {
            return { success: false, error: "NC-17 and adult-rated titles are not permitted on this server." };
        }

        // Run fast availability check for this media item (using in-memory indexed Arr and Plex lookups)
        const availability = await checkMediaAvailability(
            tmdbId,
            mediaType,
            details.imdbId,
            details.tvdbId,
            details.title,
            details.releaseDate ? details.releaseDate.split("-")[0] : undefined,
            Boolean(isKids),
            true // fetchDeepArrDetails
        );

        return {
            success: true,
            details,
            availability,
            recAvailability: {}
        };
    } catch (e: any) {
        return { success: false, error: e.message };
    }
}

/**
 * Fetch on-demand Arr monitoring details for movies or TV shows
 */
export async function getArrMonitoringDetailsAction(
    tmdbId: number,
    mediaType: "movie" | "tv",
    tvdbId?: number,
    imdbId?: string,
    title?: string,
    isKids = false
) {
    try {
        await verifyAuth();
        const monitoring = await getArrMediaMonitoringDetails(tmdbId, mediaType, tvdbId, imdbId, title, Boolean(isKids));
        return { success: true, monitoring };
    } catch (e: any) {
        return { success: false, error: e.message };
    }
}

/**
 * Request or update monitoring for specific TV episodes in Sonarr
 */
export async function requestTvEpisodesAction(payload: {
    tmdbId: number;
    tvdbId?: number;
    imdbId?: string;
    title: string;
    releaseYear?: string;
    posterPath?: string;
    backdropPath?: string;
    overview?: string;
    is4k?: boolean;
    isKids?: boolean;
    contentRating?: string;
    episodes: { seasonNumber: number; episodeNumber: number; episodeId?: number }[];
}) {
    try {
        const session = await verifyAuth();
        const user = await prisma.user.findUnique({
            where: { username: session.username }
        });

        if (!user) throw new Error("User record not found");

        const isAdmin = user.role === "ADMIN" || user.role === "SUPER_USER";
        if (!isAdmin && user.canRequest === false) {
            throw new Error("You do not have permission to submit media requests.");
        }

        if (payload.is4k && !isAdmin && !user.canRequest4k) {
            throw new Error("You do not have permission to request 4K UHD media.");
        }

        if (payload.contentRating && isNc17OrDisallowedRating(payload.contentRating)) {
            throw new Error("NC-17 and adult-rated titles cannot be requested on this server.");
        }

        if (containsAdultWords(payload.title) || containsAdultWords(payload.overview)) {
            throw new Error("Adult or sexually explicit content cannot be requested.");
        }

        if (payload.isKids && isAdultOrMatureRating(payload.contentRating)) {
            throw new Error("This title contains mature content and cannot be requested in the Kids section.");
        }

        if (!payload.episodes || payload.episodes.length === 0) {
            throw new Error("No episodes selected for request.");
        }

        const settings = await prisma.settings.findFirst({ where: { id: "global" } });
        const isTrial = (user.status === "TRIAL" || user.membershipTier === "TRIAL") && !isAdmin;
        const isKids = Boolean(payload.isKids);

        // Enforce TV request quota even for partial/episode selections
        if (!isAdmin) {
            if (isTrial) {
                const limit = user.requestLimitTv ?? settings?.seerrTrialQuotaTv ?? 3;
                if (limit > 0) {
                    const windowStartDate = user.createdAt ? new Date(user.createdAt) : new Date(0);
                    const count = await prisma.mediaRequest.count({
                        where: {
                            requestedByUsername: user.username,
                            mediaType: "tv",
                            isDual1080pChild: false,
                            status: { notIn: ["DECLINED", "FAILED"] },
                            createdAt: { gte: windowStartDate }
                        }
                    });
                    if (count >= limit) {
                        throw new Error(`You have reached your limit of ${limit} TV show requests for your trial period.`);
                    }
                }
            } else {
                const isUnlimited = settings?.seerrFullUnlimited ?? true;
                const quotaDays = user.requestLimitDays || settings?.seerrFullQuotaDays || 7;
                const limit = isUnlimited ? 0 : (user.requestLimitTv ?? settings?.seerrFullQuotaTv ?? 10);
                if (limit > 0) {
                    const windowStartDate = new Date(Date.now() - quotaDays * 24 * 60 * 60 * 1000);
                    const count = await prisma.mediaRequest.count({
                        where: {
                            requestedByUsername: user.username,
                            mediaType: "tv",
                            isDual1080pChild: false,
                            status: { notIn: ["DECLINED", "FAILED"] },
                            createdAt: { gte: windowStartDate }
                        }
                    });
                    if (count >= limit) {
                        throw new Error(`You have reached your limit of ${limit} TV show requests for this ${quotaDays}-day period.`);
                    }
                }
            }
        }

        const autoApprove = resolveMediaRequestAutoApprove({
            isAdmin,
            isTrial,
            isKids,
            mediaType: "tv",
            contentRating: payload.contentRating,
            user,
            settings
        });

        const lockKey = `tv_ep:${payload.tmdbId}:${Boolean(payload.is4k)}:${isKids}:${user.id}`;
        if (inFlightMediaRequests.has(lockKey)) {
            return { success: false, error: "This request is already being submitted. Please wait a moment." };
        }
        inFlightMediaRequests.add(lockKey);

        try {
            const requestedSeasonNumbers = Array.from(new Set(payload.episodes.map(e => e.seasonNumber)));

            if (!autoApprove) {
                const existingPending = await prisma.mediaRequest.findFirst({
                    where: {
                        tmdbId: payload.tmdbId,
                        mediaType: "tv",
                        is4k: Boolean(payload.is4k),
                        isKids,
                        status: "PENDING"
                    }
                });

                let pendingReq;
                if (existingPending) {
                    let combinedSeasons: number[] = [];
                    try {
                        if (existingPending.seasons && existingPending.seasons !== "all") {
                            combinedSeasons = JSON.parse(existingPending.seasons);
                        }
                    } catch {}
                    for (const sNum of requestedSeasonNumbers) {
                        if (!combinedSeasons.includes(sNum)) combinedSeasons.push(sNum);
                    }
                    pendingReq = await prisma.mediaRequest.update({
                        where: { id: existingPending.id },
                        data: { seasons: JSON.stringify(combinedSeasons) }
                    });
                } else {
                    pendingReq = await prisma.mediaRequest.create({
                        data: {
                            mediaType: "tv",
                            tmdbId: payload.tmdbId,
                            tvdbId: payload.tvdbId,
                            imdbId: payload.imdbId,
                            title: payload.title,
                            releaseYear: payload.releaseYear,
                            posterPath: payload.posterPath,
                            backdropPath: payload.backdropPath,
                            overview: payload.overview,
                            status: "PENDING",
                            is4k: Boolean(payload.is4k),
                            isKids,
                            contentRating: payload.contentRating,
                            requestedByUserId: user.id,
                            requestedByUsername: user.username,
                            seasons: JSON.stringify(requestedSeasonNumbers)
                        }
                    });
                }

                clearUserCache(`user_quota:${user.id}`);
                notifyMediaRequestEvent("PENDING", pendingReq.id).catch(() => {});
                logger.addLog("INFO", "SEERR", `User ${user.username} (${isTrial ? "Trial" : "Full"}) staged ${payload.episodes.length} episode(s) for "${payload.title}" awaiting admin approval.`);

                return {
                    success: true,
                    pendingApproval: true,
                    message: "Episode request submitted for administrator approval."
                };
            }

            const sonarrAppsRes = await getEnabledArrInstancesInternal("sonarr");
        const sonarrApps = sonarrAppsRes.success && sonarrAppsRes.data ? sonarrAppsRes.data : [];

        if (sonarrApps.length === 0) {
            throw new Error("No Sonarr instances configured. Please configure Sonarr in Settings -> Apps.");
        }

        // Determine target Sonarr app
        let targetApp = null;
        if (payload.isKids) {
            const preferredId = payload.is4k ? settings?.seerrKidsTv4kAppId : settings?.seerrKidsTvAppId;
            if (preferredId && preferredId !== "none") {
                targetApp = sonarrApps.find(a => a.id === preferredId);
            }
        }
        if (!targetApp) {
            const preferredId = payload.is4k ? settings?.seerrDefaultTv4kAppId : settings?.seerrDefaultTvAppId;
            if (preferredId && preferredId !== "none") {
                targetApp = sonarrApps.find(a => a.id === preferredId);
            }
        }
        if (!targetApp) {
            targetApp = payload.is4k
                ? (sonarrApps.find(a => a.name.toLowerCase().includes("4k")) || sonarrApps[0])
                : (sonarrApps.find(a => !a.name.toLowerCase().includes("4k")) || sonarrApps[0]);
        }

        if (!targetApp) {
            throw new Error("Could not resolve a suitable Sonarr instance for episode request.");
        }

        // 1. Look for existing series in Sonarr
        const seriesListRes = await arrApiGet(targetApp, "/api/v3/series");
        let existingSeries: any = null;
        if (seriesListRes.success && Array.isArray(seriesListRes.data)) {
            existingSeries = seriesListRes.data.find((s: any) => 
                (payload.tvdbId && s.tvdbId === payload.tvdbId) || 
                (payload.imdbId && s.imdbId === payload.imdbId) || 
                s.title.toLowerCase() === payload.title.toLowerCase()
            );
        }

            let servarrId: number;

            if (existingSeries) {
            servarrId = existingSeries.id;
            // Ensure series and seasons are monitored
            existingSeries.monitored = true;
            if (existingSeries.seasons && Array.isArray(existingSeries.seasons)) {
                existingSeries.seasons = existingSeries.seasons.map((s: any) => {
                    if (requestedSeasonNumbers.includes(s.seasonNumber)) {
                        return { ...s, monitored: true };
                    }
                    return s;
                });
            }
            await arrApiPut(targetApp, `/api/v3/series/${existingSeries.id}`, existingSeries).catch(() => {});

            // Fetch episodes and update specific episode monitoring
            const epRes = await arrApiGet(targetApp, `/api/v3/episode?seriesId=${existingSeries.id}`);
            const allEps: any[] = epRes.success && Array.isArray(epRes.data) ? epRes.data : [];

            const matchingEpIds: number[] = [];
            for (const reqEp of payload.episodes) {
                const found = allEps.find(e => e.seasonNumber === reqEp.seasonNumber && e.episodeNumber === reqEp.episodeNumber);
                if (found) {
                    matchingEpIds.push(found.id);
                }
            }

            if (matchingEpIds.length > 0) {
                // Update episode monitoring in Sonarr
                await arrApiPut(targetApp, `/api/v3/episode/monitor`, { episodeIds: matchingEpIds, monitored: true }).catch(async () => {
                    // Fallback to individual episode PUT if monitor endpoint is unsupported
                    for (const epId of matchingEpIds) {
                        const epObj = allEps.find(e => e.id === epId);
                        if (epObj) {
                            await arrApiPut(targetApp, `/api/v3/episode/${epId}`, { ...epObj, monitored: true }).catch(() => {});
                        }
                    }
                });

                // Trigger EpisodeSearch command
                await arrApiPost(targetApp, "/api/v3/command", { name: "EpisodeSearch", episodeIds: matchingEpIds }).catch(() => {});
            }
        } else {
            // Series not yet in Sonarr: create request and dispatch it
            const newReq = await prisma.mediaRequest.create({
                data: {
                    mediaType: "tv",
                    tmdbId: payload.tmdbId,
                    tvdbId: payload.tvdbId,
                    imdbId: payload.imdbId,
                    title: payload.title,
                    releaseYear: payload.releaseYear,
                    posterPath: payload.posterPath,
                    backdropPath: payload.backdropPath,
                    overview: payload.overview,
                    status: "APPROVED",
                    is4k: Boolean(payload.is4k),
                    isKids: Boolean(payload.isKids),
                    contentRating: payload.contentRating,
                    requestedByUserId: user.id,
                    requestedByUsername: user.username,
                    seasons: JSON.stringify(requestedSeasonNumbers)
                }
            });

            const dispatchRes = await dispatchMediaRequest(newReq.id);
            if (!dispatchRes.success) {
                throw new Error(dispatchRes.error || "Failed adding series to Sonarr.");
            }
            servarrId = dispatchRes.servarrId || 0;
        }

            // Upsert / Record MediaRequest in SQLite
            const existingReq = await prisma.mediaRequest.findFirst({
                where: {
                    tmdbId: payload.tmdbId,
                    mediaType: "tv",
                    is4k: Boolean(payload.is4k),
                    isKids
                }
            });

            if (existingReq) {
                let combinedSeasons: number[] = [];
                try {
                    if (existingReq.seasons && existingReq.seasons !== "all") {
                        combinedSeasons = JSON.parse(existingReq.seasons);
                    }
                } catch {}
                for (const sNum of requestedSeasonNumbers) {
                    if (!combinedSeasons.includes(sNum)) combinedSeasons.push(sNum);
                }

                await prisma.mediaRequest.update({
                    where: { id: existingReq.id },
                    data: {
                        status: "PROCESSING",
                        servarrAppId: targetApp.id,
                        servarrId,
                        seasons: JSON.stringify(combinedSeasons)
                    }
                });
            } else {
                await prisma.mediaRequest.create({
                    data: {
                        mediaType: "tv",
                        tmdbId: payload.tmdbId,
                        tvdbId: payload.tvdbId,
                        imdbId: payload.imdbId,
                        title: payload.title,
                        releaseYear: payload.releaseYear,
                        posterPath: payload.posterPath,
                        backdropPath: payload.backdropPath,
                        overview: payload.overview,
                        status: "PROCESSING",
                        is4k: Boolean(payload.is4k),
                        isKids,
                        contentRating: payload.contentRating,
                        requestedByUserId: user.id,
                        requestedByUsername: user.username,
                        seasons: JSON.stringify(requestedSeasonNumbers),
                        servarrAppId: targetApp.id,
                        servarrId
                    }
                });
            }

            clearUserCache(`user_quota:${user.id}`);

            // Fetch refreshed monitoring details
            const updatedMonitoring = await getArrMediaMonitoringDetails(
                payload.tmdbId,
                "tv",
                payload.tvdbId,
                payload.imdbId,
                payload.title,
                isKids
            );

            logger.addLog("INFO", "SEERR", `User ${user.username} requested ${payload.episodes.length} episodes for "${payload.title}" on Sonarr (${targetApp.name})`);

            return {
                success: true,
                message: `Successfully requested ${payload.episodes.length} episode(s) in Sonarr (${targetApp.name})!`,
                arrMonitoring: updatedMonitoring
            };
        } finally {
            inFlightMediaRequests.delete(lockKey);
        }
    } catch (e: any) {
        return { success: false, error: e.message };
    }
}

/**
 * Fetch episode details for a TV season
 */
export async function getTvSeasonEpisodesAction(tvId: number, seasonNumber: number) {
    try {
        await verifyAuth();
        const cacheKey = `tv_season:${tvId}:${seasonNumber}`;
        const episodes = await getOrFetchMediaCache<TmdbEpisodeInfo[]>(
            cacheKey,
            async () => {
                return await getTmdbTvSeasonDetails(tvId, seasonNumber);
            },
            { ttlMs: TTL_MEDIA_DETAILS, staleTtlMs: STALE_MEDIA_DETAILS }
        );
        return { success: true, episodes };
    } catch (e: any) {
        return { success: false, error: e.message };
    }
}

/**
 * Get the current user's request quota and permissions
 * Differentiates Full Accounts (unlimited / auto-approved) vs Trial Accounts (limited / approval required)
 */
export async function getUserRequestQuotaAction() {
    try {
        const session = await verifyAuth();
        const user = await prisma.user.findUnique({
            where: { username: session.username }
        });

        if (!user) {
            return { success: false, error: "User not found" };
        }

        const userQuotaKey = `user_quota:${user.id}`;
        const cachedQuota = getUserCache<any>(userQuotaKey);
        if (cachedQuota) {
            return { success: true, data: cachedQuota };
        }

        const settings = await prisma.settings.findFirst({ where: { id: "global" } });

        const isAdmin = user.role === "ADMIN" || user.role === "SUPER_USER";
        const isTrial = (user.status === "TRIAL" || (user as any).isTrial === true) && user.status !== "APPROVED" && !isAdmin;
        const accountTier: "ADMIN" | "FULL" | "TRIAL" = isAdmin ? "ADMIN" : isTrial ? "TRIAL" : "FULL";

        const canRequest = user.canRequest ?? true;
        const canRequest4k = isAdmin || (user.canRequest4k ?? false);

        // Auto approval determination
        let autoApproveMovies: boolean;
        let autoApproveTv: boolean;

        if (isAdmin) {
            autoApproveMovies = true;
            autoApproveTv = true;
        } else if (isTrial) {
            autoApproveMovies = settings?.seerrTrialAutoApprove ?? false;
            autoApproveTv = settings?.seerrTrialAutoApprove ?? false;
        } else {
            // Full Account
            autoApproveMovies = settings?.seerrFullAutoApprove ?? (settings?.seerrAutoApproveAll ?? true);
            autoApproveTv = settings?.seerrFullAutoApprove ?? (settings?.seerrAutoApproveAll ?? true);
        }

        if (user.autoApproveMovies !== undefined && user.autoApproveMovies !== null) {
            autoApproveMovies = user.autoApproveMovies;
        }
        if (user.autoApproveTv !== undefined && user.autoApproveTv !== null) {
            autoApproveTv = user.autoApproveTv;
        }

        // Quota window (days) and limits
        let quotaDays: number;
        let movieLimit: number;
        let tvLimit: number;

        if (isAdmin) {
            quotaDays = 7;
            movieLimit = 0; // 0 = unlimited
            tvLimit = 0;
        } else if (isTrial) {
            quotaDays = 0; // Trial accounts are governed by the Access Control trial duration
            movieLimit = user.requestLimitMovies ?? settings?.seerrTrialQuotaMovies ?? 3;
            tvLimit = user.requestLimitTv ?? settings?.seerrTrialQuotaTv ?? 3;
        } else {
            // Full Account
            const isUnlimited = settings?.seerrFullUnlimited ?? true;
            quotaDays = user.requestLimitDays || settings?.seerrFullQuotaDays || 7;
            movieLimit = isUnlimited ? 0 : (user.requestLimitMovies ?? settings?.seerrFullQuotaMovies ?? 10);
            tvLimit = isUnlimited ? 0 : (user.requestLimitTv ?? settings?.seerrFullQuotaTv ?? 10);
        }

        const windowStartDate = isTrial
            ? (user.createdAt ? new Date(user.createdAt) : new Date(0))
            : new Date(Date.now() - quotaDays * 24 * 60 * 60 * 1000);

        // Count user's requests within window (exclude dual 1080p child companions and declined/failed requests)
        const [recentMovieCount, recentTvCount] = await Promise.all([
            prisma.mediaRequest.count({
                where: {
                    requestedByUsername: user.username,
                    mediaType: "movie",
                    isDual1080pChild: false,
                    status: { notIn: ["DECLINED", "FAILED"] },
                    createdAt: { gte: windowStartDate }
                }
            }),
            prisma.mediaRequest.count({
                where: {
                    requestedByUsername: user.username,
                    mediaType: "tv",
                    isDual1080pChild: false,
                    status: { notIn: ["DECLINED", "FAILED"] },
                    createdAt: { gte: windowStartDate }
                }
            })
        ]);

        const quotaData = {
            accountTier,
            canRequest,
            canRequest4k,
            autoApproveMovies,
            autoApproveTv,
            quotaDays,
            movies: {
                used: recentMovieCount,
                limit: movieLimit, // 0 = unlimited
                remaining: movieLimit === 0 ? null : Math.max(0, movieLimit - recentMovieCount)
            },
            tv: {
                used: recentTvCount,
                limit: tvLimit, // 0 = unlimited
                remaining: tvLimit === 0 ? null : Math.max(0, tvLimit - recentTvCount)
            }
        };
        setUserCache(userQuotaKey, quotaData, 3 * 60 * 1000); // 3 minutes fresh
        return {
            success: true,
            data: quotaData
        };
    } catch (e: any) {
        return { success: false, error: e.message };
    }
}

/**
 * Submit a Media Request for a Movie or TV Show
 * Supports Kids rating rules, Full vs Trial limits, and 4K companion ingestion
 */
export async function submitMediaRequestAction(payload: {
    mediaType: "movie" | "tv";
    tmdbId: number;
    tvdbId?: number;
    imdbId?: string;
    title: string;
    releaseYear?: string;
    posterPath?: string;
    backdropPath?: string;
    overview?: string;
    is4k?: boolean;
    isKids?: boolean;
    contentRating?: string;
    seasons?: number[] | "all";
    servarrAppId?: string;
    qualityProfileId?: number;
    rootFolderPath?: string;
}) {
    try {
        const session = await verifyAuth();
        const user = await prisma.user.findUnique({
            where: { username: session.username }
        });

        if (!user) throw new Error("User record not found");

        const isAdmin = user.role === "ADMIN" || user.role === "SUPER_USER";
        if (!isAdmin && user.canRequest === false) {
            throw new Error("You do not have permission to submit media requests.");
        }

        if (payload.is4k && !isAdmin && !user.canRequest4k) {
            throw new Error("You do not have permission to request 4K UHD media.");
        }

        const isTrial = (user.status === "TRIAL" || (user as any).isTrial === true) && user.status !== "APPROVED" && !isAdmin;
        const settings = await prisma.settings.findFirst({ where: { id: "global" } });

        // Global NC-17 / Disallowed Rating Guard
        if (payload.contentRating && isNc17OrDisallowedRating(payload.contentRating)) {
            throw new Error("NC-17 and adult-rated titles cannot be requested on this server.");
        }

        // Kids Section Verification & Approval Rules
        if (payload.isKids) {
            if (isAdultOrMatureRating(payload.contentRating)) {
                throw new Error(`This title contains mature content (rated ${payload.contentRating || "R/TV-MA"}) and cannot be requested in the Kids section.`);
            }
        }

        // Evaluate user quota if not admin
        if (!isAdmin) {
            if (isTrial) {
                const limit = payload.mediaType === "movie"
                    ? (user.requestLimitMovies ?? settings?.seerrTrialQuotaMovies ?? 3)
                    : (user.requestLimitTv ?? settings?.seerrTrialQuotaTv ?? 3);

                if (limit > 0) {
                    const windowStartDate = user.createdAt ? new Date(user.createdAt) : new Date(0);
                    const count = await prisma.mediaRequest.count({
                        where: {
                            requestedByUsername: user.username,
                            mediaType: payload.mediaType,
                            isDual1080pChild: false,
                            status: { notIn: ["DECLINED", "FAILED"] },
                            createdAt: { gte: windowStartDate }
                        }
                    });

                    if (count >= limit) {
                        throw new Error(`You have reached your limit of ${limit} ${payload.mediaType === "movie" ? "movie" : "TV show"} requests for your trial period.`);
                    }
                }
            } else {
                const isUnlimited = settings?.seerrFullUnlimited ?? true;
                const quotaDays = user.requestLimitDays || settings?.seerrFullQuotaDays || 7;
                const limit = isUnlimited ? 0 : (payload.mediaType === "movie"
                    ? (user.requestLimitMovies ?? settings?.seerrFullQuotaMovies ?? 10)
                    : (user.requestLimitTv ?? settings?.seerrFullQuotaTv ?? 10));

                if (limit > 0) {
                    const windowStartDate = new Date(Date.now() - quotaDays * 24 * 60 * 60 * 1000);
                    const count = await prisma.mediaRequest.count({
                        where: {
                            requestedByUsername: user.username,
                            mediaType: payload.mediaType,
                            isDual1080pChild: false,
                            status: { notIn: ["DECLINED", "FAILED"] },
                            createdAt: { gte: windowStartDate }
                        }
                    });

                    if (count >= limit) {
                        throw new Error(`You have reached your limit of ${limit} ${payload.mediaType === "movie" ? "movie" : "TV show"} requests for this ${quotaDays}-day period.`);
                    }
                }
            }
        }

        // Check if request already exists
        // Content & Rating Validation Guardrails
        if (isNc17OrDisallowedRating(payload.contentRating) || containsAdultWords(payload.title) || containsAdultWords(payload.overview)) {
            return {
                success: false,
                error: "Adult or sexually explicit content cannot be requested."
            };
        }

        if (payload.isKids) {
            if (isAdultOrMatureRating(payload.contentRating)) {
                return {
                    success: false,
                    error: `This content has a mature rating (${payload.contentRating || "18+"}) and cannot be requested for the Kids library.`
                };
            }
        }

        const isKids = Boolean(payload.isKids);
        const lockKey = `${payload.mediaType}:${payload.tmdbId}:${Boolean(payload.is4k)}:${isKids}`;
        if (inFlightMediaRequests.has(lockKey)) {
            return {
                success: false,
                error: "This request is already being submitted. Please wait a moment."
            };
        }
        inFlightMediaRequests.add(lockKey);

        try {
            const existing = await prisma.mediaRequest.findFirst({
                where: {
                    tmdbId: payload.tmdbId,
                    mediaType: payload.mediaType,
                    is4k: Boolean(payload.is4k),
                    isKids
                }
            });

            if (existing && existing.status !== "DECLINED" && existing.status !== "FAILED") {
                // Already active request
                return {
                    success: true,
                    message: `This ${payload.mediaType === "movie" ? "movie" : "TV series"} has already been requested by ${existing.requestedByUsername}.`,
                    request: existing
                };
            }

            // Determine approval status based on Section, Rating, and Account Tier
            const autoApprove = resolveMediaRequestAutoApprove({
                isAdmin,
                isTrial,
                isKids,
                mediaType: payload.mediaType,
                contentRating: payload.contentRating,
                user,
                settings
            });

            const initialStatus = autoApprove ? "APPROVED" : "PENDING";

            // Create request in database
            const seasonsJson = payload.seasons 
                ? (payload.seasons === "all" ? "all" : JSON.stringify(payload.seasons)) 
                : undefined;

            const newRequest = await prisma.mediaRequest.create({
                data: {
                    mediaType: payload.mediaType,
                    tmdbId: payload.tmdbId,
                    tvdbId: payload.tvdbId,
                    imdbId: payload.imdbId,
                    title: payload.title,
                    releaseYear: payload.releaseYear,
                    posterPath: payload.posterPath,
                    backdropPath: payload.backdropPath,
                    overview: payload.overview,
                    status: initialStatus,
                    is4k: Boolean(payload.is4k),
                    isKids,
                    contentRating: payload.contentRating,
                    requestedByUserId: user.id,
                    requestedByUsername: user.username,
                    seasons: seasonsJson,
                    servarrAppId: payload.servarrAppId,
                    qualityProfileId: payload.qualityProfileId,
                    rootFolderPath: payload.rootFolderPath
                }
            });

            clearUserCache(`user_quota:${user.id}`);
            logger.addLog("INFO", "SEERR", `User ${user.username} (${isTrial ? "Trial" : "Full"}) submitted request for "${payload.title}" (${payload.mediaType.toUpperCase()}${isKids ? " - Kids" : ""}) - Status: ${initialStatus}`);

            // If auto-approved, trigger immediate Servarr dispatch and notification
            if (autoApprove) {
                const dispatchRes = await dispatchMediaRequest(newRequest.id);
                if (!dispatchRes.success) {
                    logger.addLog("WARN", "SEERR", `Auto-dispatch for request "${payload.title}" encountered an issue: ${dispatchRes.error}`);
                }
                notifyMediaRequestEvent("AUTO_APPROVED", newRequest.id).catch(() => {});
            } else {
                notifyMediaRequestEvent("PENDING", newRequest.id).catch(() => {});
            }

            return {
                success: true,
                message: autoApprove ? "Request approved and sent to downloader!" : "Request submitted for administrator approval.",
                request: newRequest
            };
        } finally {
            inFlightMediaRequests.delete(lockKey);
        }
    } catch (e: any) {
        return { success: false, error: e.message };
    }
}

/**
 * Reconciles native BookRequest records with MediaRequest for unified request views
 */
export async function reconcileBookRequestsWithMediaRequests(targetUsername?: string, force = false) {
    if (await isDirectExternalServerActionCall()) {
        await verifyAuth();
    }
    try {
        const now = Date.now();
        if (!force && !targetUsername && (now - lastReconcileTime < RECONCILE_THROTTLE_MS)) {
            return;
        }
        if (!targetUsername) {
            lastReconcileTime = now;
        }

        await ensureSchemaColumns();
        // 1. Fetch book requests
        const bookReqs = await prisma.bookRequest.findMany({
            where: targetUsername ? {
                OR: [
                    { requestedBy: targetUsername },
                    { requestedBy: { contains: targetUsername } }
                ]
            } : undefined,
            orderBy: { createdAt: "desc" },
            take: 300
        });

        if (bookReqs.length === 0) return;

        // 2. Fetch existing media requests for books
        const existingMediaReqs = await prisma.mediaRequest.findMany({
            where: {
                mediaType: { in: ["book", "ebook", "audiobook"] }
            }
        });

        // 3. Fetch books in library with libraryId to check shelf-scoped availability
        const allBooks = await prisma.book.findMany({
            where: { fileType: { not: "missing" } },
            select: { id: true, title: true, author: true, mediaType: true, libraryId: true }
        });

        // Index books by exact target library shelf: `${mType}:${normTitle}:${libraryId}`
        const libraryBookByLibSet = new Set<string>();
        // Index books globally across all shelves: `${mType}:${normTitle}`
        const libraryBookAnySet = new Set<string>();

        for (const b of allBooks) {
            const mType = (b.mediaType === "audiobook") ? "audiobook" : "ebook";
            const normT = (b.title || "").toLowerCase().replace(/[^a-z0-9]/g, "").trim();
            if (b.libraryId) {
                libraryBookByLibSet.add(`${mType}:${normT}:${b.libraryId}`);
            }
            libraryBookAnySet.add(`${mType}:${normT}`);
        }

        // Index existing media requests by normalized key
        const mediaReqMap = new Map<string, typeof existingMediaReqs[0]>();
        for (const mr of existingMediaReqs) {
            const mType = (mr.mediaType === "audiobook") ? "audiobook" : "ebook";
            const normTitle = (mr.title || "").toLowerCase().replace(/[^a-z0-9]/g, "").trim();
            const normUser = (mr.requestedByUsername || "").toLowerCase().trim();
            mediaReqMap.set(`${mType}:${normTitle}:${normUser}`, mr);
            mediaReqMap.set(`${mType}:${normTitle}`, mr);
        }

        // Reconcile each BookRequest
        for (const br of bookReqs) {
            const mType = (br.mediaType === "audiobook") ? "audiobook" : "ebook";
            const normTitle = (br.title || "").toLowerCase().replace(/[^a-z0-9]/g, "").trim();
            const normUser = (br.requestedBy || "").toLowerCase().trim();

            const match = mediaReqMap.get(`${mType}:${normTitle}:${normUser}`) ||
                          mediaReqMap.get(`${mType}:${normTitle}`);

            // Determine target library: prefer BookRequest.libraryId, fallback to match.bookLibraryId
            const targetLibId = br.libraryId || match?.bookLibraryId || null;

            // Strict shelf-scoped availability check:
            // If targetLibId is known, ONLY mark inLibrary if present in that specific library!
            let inLibrary = false;
            if (targetLibId) {
                inLibrary = libraryBookByLibSet.has(`${mType}:${normTitle}:${targetLibId}`);
            } else {
                inLibrary = libraryBookAnySet.has(`${mType}:${normTitle}`);
            }

            // Determine effective status
            let mappedStatus = "PENDING";
            const brStatus = (br.status || "").toLowerCase();

            if (inLibrary) {
                mappedStatus = "AVAILABLE";
            } else if (brStatus === "searching") {
                mappedStatus = "SEARCHING";
            } else if (brStatus === "downloading") {
                mappedStatus = "DOWNLOADING";
            } else if (brStatus === "approved") {
                mappedStatus = "APPROVED";
            } else if (brStatus === "rejected" || brStatus === "declined") {
                mappedStatus = "DECLINED";
            } else if (brStatus === "failed" || brStatus.startsWith("failed -")) {
                mappedStatus = "FAILED";
            } else if (brStatus === "downloaded" || brStatus === "available") {
                // If marked downloaded/available in BookRequest but missing from the target shelf,
                // do NOT falsely mark AVAILABLE in Shelf. Mark SEARCHING so it gets acquired.
                mappedStatus = "SEARCHING";
            }

            // If existing MediaRequest was explicitly declined, preserve DECLINED and synchronize BookRequest
            if (match?.status === "DECLINED") {
                mappedStatus = "DECLINED";
                if (br.status !== "Rejected") {
                    await prisma.bookRequest.update({
                        where: { id: br.id },
                        data: { status: "Rejected" }
                    }).catch(() => {});
                }
            }

            // Resolve valid cover artwork, healing missing or "?lib=" corrupted covers
            let resolvedCover = (br.coverUrl && !br.coverUrl.startsWith("?lib=")) 
                ? br.coverUrl 
                : (match?.posterPath && !match.posterPath.startsWith("?lib=") ? match.posterPath : null);

            if (!resolvedCover) {
                try {
                    const { fetchBookCover } = await import("./actions");
                    const fetched = await fetchBookCover(br.title, br.author || "Unknown Author", mType);
                    if (fetched && fetched !== "local") {
                        resolvedCover = fetched;
                        await prisma.bookRequest.update({
                            where: { id: br.id },
                            data: { coverUrl: resolvedCover }
                        }).catch(() => {});
                    }
                } catch {}
            }

            if (!match) {
                // Create missing MediaRequest record
                const created = await prisma.mediaRequest.create({
                    data: {
                        mediaType: mType,
                        title: br.title,
                        requestedByUsername: br.requestedBy,
                        requestedByUserId: br.requestedByUserId || null,
                        userEmail: br.userEmail || null,
                        kindleEmail: br.kindleEmail || null,
                        bookAuthor: br.author || null,
                        bookSeries: br.series || null,
                        bookVolume: br.volumeNumber || null,
                        bookLibraryId: targetLibId,
                        sendToKindle: Boolean(br.sendToKindle),
                        posterPath: resolvedCover || null,
                        releaseYear: br.publishYear || null,
                        status: mappedStatus,
                        downloadProgress: mappedStatus === "AVAILABLE" ? 100 : (mappedStatus === "DOWNLOADING" ? 50 : null),
                        createdAt: br.createdAt || new Date()
                    }
                }).catch(() => null);

                if (created) {
                    mediaReqMap.set(`${mType}:${normTitle}:${normUser}`, created);
                }
            } else {
                // Synchronize status and heal missing posterPath
                const needsPosterUpdate = Boolean(resolvedCover && (!match.posterPath || match.posterPath.startsWith("?lib=")));
                if (match.status !== mappedStatus || match.bookLibraryId !== targetLibId || needsPosterUpdate) {
                    await prisma.mediaRequest.update({
                        where: { id: match.id },
                        data: {
                            status: mappedStatus,
                            bookLibraryId: targetLibId || match.bookLibraryId,
                            ...(needsPosterUpdate ? { posterPath: resolvedCover } : {}),
                            downloadProgress: mappedStatus === "AVAILABLE" ? 100 : (mappedStatus === "FAILED" || mappedStatus === "DECLINED" ? 0 : match.downloadProgress),
                            availableAt: mappedStatus === "AVAILABLE" ? (match.availableAt || new Date()) : null
                        }
                    }).catch(() => {});
                }
            }
        }

        // 4. Heal any loose MediaRequests for audiobooks and books missing cover artwork
        try {
            const looseRequestsWithoutPoster = await prisma.mediaRequest.findMany({
                where: {
                    mediaType: { in: ["book", "ebook", "audiobook"] },
                    OR: [
                        { posterPath: null },
                        { posterPath: "" },
                        { posterPath: { startsWith: "?lib=" } }
                    ]
                },
                take: 8
            });

            if (looseRequestsWithoutPoster.length > 0) {
                const { fetchBookCover } = await import("./actions");
                for (const lr of looseRequestsWithoutPoster) {
                    try {
                        const cov = await fetchBookCover(lr.title, lr.bookAuthor || "Unknown Author", lr.mediaType === "audiobook" ? "audiobook" : "ebook");
                        if (cov && cov !== "local") {
                            await prisma.mediaRequest.update({
                                where: { id: lr.id },
                                data: { posterPath: cov }
                            }).catch(() => {});
                        }
                    } catch {}
                }
            }
        } catch {}
    } catch (e: any) {
        console.warn("[SEERR-RECONCILE] Error reconciling book requests:", e?.message || e);
    }
}

/**
 * Fetch all media requests with optional filters (for Admin or Requests view)
 */
export async function getAllMediaRequestsAction(filters?: {
    status?: string;
    mediaType?: string;
    is4k?: boolean;
    requestedBy?: string;
    search?: string;
    page?: number;
    limit?: number;
}) {
    try {
        const session = await verifyAuth();
        await reconcileBookRequestsWithMediaRequests(
            session.role !== "ADMIN" && session.role !== "SUPER_USER" ? session.username : undefined
        );

        const page = filters?.page || 1;
        const limit = filters?.limit || 50;
        const skip = (page - 1) * limit;

        const where: any = {};
        if (filters?.status && filters.status !== "ALL") {
            if (filters.status === "PROCESSING") {
                where.status = { in: ["PROCESSING", "APPROVED", "SEARCHING", "DOWNLOADING"] };
            } else if (filters.status === "AVAILABLE") {
                where.status = { in: ["AVAILABLE", "PARTIALLY_AVAILABLE", "Downloaded"] };
            } else if (filters.status === "FAILED") {
                where.status = { in: ["FAILED", "DECLINED", "Rejected"] };
            } else if (filters.status === "PENDING") {
                where.status = { in: ["PENDING", "Pending"] };
            } else {
                where.status = filters.status;
            }
        }
        if (filters?.mediaType && filters.mediaType !== "ALL") {
            if (filters.mediaType === "book" || filters.mediaType === "ebook") {
                where.mediaType = { in: ["book", "ebook"] };
            } else {
                where.mediaType = filters.mediaType;
            }
        }
        if (filters?.is4k !== undefined) {
            where.is4k = filters.is4k;
        }
        if (filters?.requestedBy) {
            where.requestedByUsername = filters.requestedBy;
        }
        if (filters?.search && filters.search.trim()) {
            const term = filters.search.trim();
            where.OR = [
                { title: { contains: term } },
                { bookAuthor: { contains: term } },
                { requestedByUsername: { contains: term } }
            ];
        }
        if (session.role !== "ADMIN" && session.role !== "SUPER_USER") {
            const callerScope = [
                { requestedByUsername: session.username },
                ...(session.userId ? [{ requestedByUserId: session.userId }] : []),
                ...(session.email ? [{ userEmail: session.email }] : [])
            ];
            if (where.OR) {
                where.AND = [{ OR: where.OR }, { OR: callerScope }];
                delete where.OR;
            } else {
                where.OR = callerScope;
            }
            delete where.requestedByUsername;
        }

        const [requests, total] = await Promise.all([
            prisma.mediaRequest.findMany({
                where,
                orderBy: { createdAt: "desc" },
                skip,
                take: limit
            }),
            prisma.mediaRequest.count({ where })
        ]);

        return {
            success: true,
            data: requests,
            total,
            page,
            totalPages: Math.ceil(total / limit)
        };
    } catch (e: any) {
        return { success: false, error: e.message };
    }
}

/**
 * Fetch requests submitted by the logged-in user
 */
export async function getUserMediaRequestsAction() {
    try {
        const session = await verifyAuth();
        await reconcileBookRequestsWithMediaRequests(session.username);
        const requests = await prisma.mediaRequest.findMany({
            where: {
                OR: [
                    { requestedByUsername: session.username },
                    ...(session.userId ? [{ requestedByUserId: session.userId }] : []),
                    ...(session.email ? [{ userEmail: session.email }] : [])
                ]
            },
            orderBy: { createdAt: "desc" }
        });
        return { success: true, data: requests };
    } catch (e: any) {
        return { success: false, error: e.message };
    }
}

/**
 * Approve a pending media request (Admin only)
 */
export async function approveMediaRequestAction(requestId: string) {
    try {
        await verifyAdmin();
        const req = await prisma.mediaRequest.findUnique({ where: { id: requestId } });
        if (!req) throw new Error("Request not found");

        await prisma.mediaRequest.update({
            where: { id: requestId },
            data: { status: "APPROVED", errorMessage: null }
        });

        // If book/audiobook, update corresponding BookRequest
        if (req.mediaType === "book" || req.mediaType === "ebook" || req.mediaType === "audiobook") {
            await prisma.bookRequest.updateMany({
                where: {
                    title: req.title,
                    requestedBy: req.requestedByUsername
                },
                data: { status: "Approved" }
            }).catch(() => {});
        }

        const dispatchRes = await dispatchMediaRequest(requestId);
        notifyMediaRequestEvent("APPROVED", requestId).catch(() => {});
        safeRevalidatePath("/requests");
        safeRevalidatePath("/discover");
        safeRevalidatePath("/library");
        return {
            success: true,
            message: dispatchRes.success ? "Request approved and dispatched!" : `Approved, but dispatch failed: ${dispatchRes.error}`
        };
    } catch (e: any) {
        return { success: false, error: e.message };
    }
}

/**
 * Bulk approve media requests (Admin only)
 */
export async function bulkApproveMediaRequestsAction(requestIds: string[]) {
    try {
        await verifyAdmin();

        if (!requestIds || !Array.isArray(requestIds) || requestIds.length === 0) {
            return { success: false, error: "No requests specified for approval." };
        }

        const targets = await prisma.mediaRequest.findMany({
            where: {
                id: { in: requestIds }
            }
        });

        let approvedCount = 0;
        let failCount = 0;

        for (const req of targets) {
            try {
                await prisma.mediaRequest.update({
                    where: { id: req.id },
                    data: { status: "APPROVED", errorMessage: null }
                });

                if (req.mediaType === "book" || req.mediaType === "ebook" || req.mediaType === "audiobook") {
                    await prisma.bookRequest.updateMany({
                        where: {
                            title: req.title,
                            requestedBy: req.requestedByUsername
                        },
                        data: { status: "Approved" }
                    }).catch(() => {});
                }

                const dispatchRes = await dispatchMediaRequest(req.id);
                if (dispatchRes.success) {
                    notifyMediaRequestEvent("APPROVED", req.id).catch(() => {});
                    approvedCount++;
                } else {
                    notifyMediaRequestEvent("FAILED", req.id, { errorMessage: dispatchRes.error }).catch(() => {});
                    failCount++;
                }
            } catch (err: any) {
                failCount++;
            }
        }

        safeRevalidatePath("/requests");
        safeRevalidatePath("/discover");
        safeRevalidatePath("/library");

        return {
            success: true,
            count: approvedCount,
            failCount,
            message: `Approved ${approvedCount} request(s)${failCount > 0 ? ` (${failCount} had dispatch errors)` : ""}.`
        };
    } catch (e: any) {
        return { success: false, error: e.message };
    }
}

/**
 * Decline a media request (Admin only)
 */
export async function declineMediaRequestAction(requestId: string, reason?: string) {
    try {
        await verifyAdmin();
        const req = await prisma.mediaRequest.findUnique({ where: { id: requestId } });
        if (!req) throw new Error("Request not found");

        await prisma.mediaRequest.update({
            where: { id: requestId },
            data: {
                status: "DECLINED",
                errorMessage: reason || "Request declined by administrator"
            }
        });

        if (req.is4k) {
            await prisma.mediaRequest.updateMany({
                where: { parent4kRequestId: req.id, status: { notIn: ["AVAILABLE", "DECLINED"] } },
                data: {
                    status: "DECLINED",
                    errorMessage: reason || "Parent 4K request declined by administrator"
                }
            }).catch(() => {});
        }

        if (req.mediaType === "book" || req.mediaType === "ebook" || req.mediaType === "audiobook") {
            await prisma.bookRequest.updateMany({
                where: {
                    title: req.title,
                    requestedBy: req.requestedByUsername
                },
                data: { status: "Rejected" }
            }).catch(() => {});
        }

        notifyMediaRequestEvent("DECLINED", requestId, { declineReason: reason }).catch(() => {});
        safeRevalidatePath("/requests");
        safeRevalidatePath("/discover");
        safeRevalidatePath("/library");
        return { success: true, message: "Request declined." };
    } catch (e: any) {
        return { success: false, error: e.message };
    }
}

/**
 * Bulk decline/reject media requests (Admin only)
 */
export async function bulkDeclineMediaRequestsAction(requestIds: string[], reason?: string) {
    try {
        await verifyAdmin();

        if (!requestIds || !Array.isArray(requestIds) || requestIds.length === 0) {
            return { success: false, error: "No requests specified for decline." };
        }

        const targets = await prisma.mediaRequest.findMany({
            where: { id: { in: requestIds } }
        });

        const validIds = targets.map(t => t.id);

        const updateRes = await prisma.mediaRequest.updateMany({
            where: {
                OR: [
                    { id: { in: validIds } },
                    { parent4kRequestId: { in: validIds }, status: { notIn: ["AVAILABLE", "DECLINED"] } }
                ]
            },
            data: {
                status: "DECLINED",
                errorMessage: reason || "Request declined by administrator"
            }
        });

        for (const req of targets) {
            if (req.mediaType === "book" || req.mediaType === "ebook" || req.mediaType === "audiobook") {
                await prisma.bookRequest.updateMany({
                    where: {
                        title: req.title,
                        requestedBy: req.requestedByUsername
                    },
                    data: { status: "Rejected" }
                }).catch(() => {});
            }
            notifyMediaRequestEvent("DECLINED", req.id, { declineReason: reason }).catch(() => {});
        }

        safeRevalidatePath("/requests");
        safeRevalidatePath("/discover");
        safeRevalidatePath("/library");

        return {
            success: true,
            count: updateRes.count,
            message: `Successfully declined/rejected ${updateRes.count} request(s).`
        };
    } catch (e: any) {
        return { success: false, error: e.message };
    }
}

/**
 * Retry a failed media request
 */
export async function retryMediaRequestAction(requestId: string) {
    try {
        const session = await verifyAuth();
        const req = await prisma.mediaRequest.findUnique({ where: { id: requestId } });
        if (!req) throw new Error("Request not found");

        const isAdmin = session.role === "ADMIN" || session.role === "SUPER_USER";
        if (!isAdmin && req.requestedByUsername !== session.username) {
            throw new Error("Unauthorized to retry this request");
        }

        await prisma.mediaRequest.update({
            where: { id: requestId },
            data: { status: "APPROVED", errorMessage: null }
        });

        const dispatchRes = await dispatchMediaRequest(requestId);
        if (!dispatchRes.success) {
            notifyMediaRequestEvent("FAILED", requestId, { errorMessage: dispatchRes.error }).catch(() => {});
        } else {
            notifyMediaRequestEvent("APPROVED", requestId).catch(() => {});
        }
        safeRevalidatePath("/requests");
        safeRevalidatePath("/discover");
        safeRevalidatePath("/library");
        return {
            success: dispatchRes.success,
            message: dispatchRes.success ? "Request retried successfully!" : `Retry failed: ${dispatchRes.error}`
        };
    } catch (e: any) {
        return { success: false, error: e.message };
    }
}

/**
 * Delete a media request (and associated BookRequest or companion 4k/1080p records)
 */
export async function deleteMediaRequestAction(requestId: string) {
    try {
        const session = await verifyAuth();
        const req = await prisma.mediaRequest.findUnique({ where: { id: requestId } });
        if (!req) return { success: true, message: "Request already deleted." };

        const isAdmin = session.role === "ADMIN" || session.role === "SUPER_USER";
        if (!isAdmin && req.requestedByUsername !== session.username) {
            throw new Error("Unauthorized to delete this request");
        }

        // 1. Permanently delete matching BookRequest records so they cannot resurrect on sync/refresh
        if (req.mediaType === "book" || req.mediaType === "ebook" || req.mediaType === "audiobook" || req.bookAuthor || req.bookLibraryId) {
            const cleanTitle = (req.title || "").trim();
            const cleanAuthor = (req.bookAuthor || "").trim();
            const mType = req.mediaType === "audiobook" ? "audiobook" : "ebook";

            await prisma.bookRequest.deleteMany({
                where: isAdmin
                    ? {
                        OR: [
                            { title: cleanTitle, requestedBy: req.requestedByUsername },
                            { title: cleanTitle, mediaType: mType },
                            ...(cleanAuthor ? [{ title: cleanTitle, author: cleanAuthor }] : []),
                            { title: cleanTitle }
                        ]
                    }
                    : {
                        title: cleanTitle,
                        requestedBy: session.username
                    }
            }).catch(() => {});
        }

        // 2. Cascade delete companion dual 1080p copy or parent 4k copy
        if (req.is4k) {
            await prisma.mediaRequest.deleteMany({
                where: { parent4kRequestId: req.id }
            }).catch(() => {});
        } else if (req.parent4kRequestId) {
            await prisma.mediaRequest.deleteMany({
                where: { id: req.parent4kRequestId }
            }).catch(() => {});
        }

        // 3. Delete from MediaRequest
        await prisma.mediaRequest.delete({ where: { id: requestId } });

        clearUserCache("user_quota");
        safeRevalidatePath("/requests");
        safeRevalidatePath("/discover");
        safeRevalidatePath("/library");
        return { success: true, message: "Request permanently deleted." };
    } catch (e: any) {
        return { success: false, error: e.message };
    }
}

/**
 * Bulk delete media requests (and associated BookRequest or companion 4k/1080p records)
 */
export async function bulkDeleteMediaRequestsAction(requestIds: string[]) {
    try {
        if (!requestIds || !Array.isArray(requestIds) || requestIds.length === 0) {
            return { success: false, error: "No requests specified for deletion." };
        }

        const session = await verifyAuth();
        const isAdmin = session.role === "ADMIN" || session.role === "SUPER_USER";

        const targets = await prisma.mediaRequest.findMany({
            where: {
                id: { in: requestIds },
                ...(isAdmin ? {} : { requestedByUsername: session.username })
            }
        });

        if (targets.length === 0) {
            return { success: true, count: 0, message: "No matching requests found." };
        }

        const validIds = targets.map(t => t.id);

        for (const req of targets) {
            if (req.mediaType === "book" || req.mediaType === "ebook" || req.mediaType === "audiobook" || req.bookAuthor || req.bookLibraryId) {
                const cleanTitle = (req.title || "").trim();
                const cleanAuthor = (req.bookAuthor || "").trim();
                const mType = req.mediaType === "audiobook" ? "audiobook" : "ebook";

                await prisma.bookRequest.deleteMany({
                    where: isAdmin
                        ? {
                            OR: [
                                { title: cleanTitle, requestedBy: req.requestedByUsername },
                                { title: cleanTitle, mediaType: mType },
                                ...(cleanAuthor ? [{ title: cleanTitle, author: cleanAuthor }] : []),
                                { title: cleanTitle }
                            ]
                        }
                        : {
                            title: cleanTitle,
                            requestedBy: session.username
                        }
                }).catch(() => {});
            }

            if (req.is4k) {
                await prisma.mediaRequest.deleteMany({
                    where: { parent4kRequestId: req.id }
                }).catch(() => {});
            } else if (req.parent4kRequestId) {
                await prisma.mediaRequest.deleteMany({
                    where: { id: req.parent4kRequestId }
                }).catch(() => {});
            }
        }

        const deleteRes = await prisma.mediaRequest.deleteMany({
            where: { id: { in: validIds } }
        });

        safeRevalidatePath("/requests");
        safeRevalidatePath("/discover");
        safeRevalidatePath("/library");

        return {
            success: true,
            count: deleteRes.count,
            message: `Successfully deleted ${deleteRes.count} request(s).`
        };
    } catch (e: any) {
        return { success: false, error: e.message };
    }
}

/**
 * Internal runner to synchronize request download progress from Radarr/Sonarr queues and reconcile Plex availability
 */
export async function syncMediaRequestsQueueAndAvailabilityInternal(): Promise<{ success: boolean; updatedCount?: number; error?: string }> {
    try {
        if (await isDirectExternalServerActionCall()) {
            await verifyAdmin();
        }
        await reconcileBookRequestsWithMediaRequests(undefined, true);

        const activeRequests = await prisma.mediaRequest.findMany({
            where: {
                status: { in: ["PROCESSING", "APPROVED", "PENDING", "SEARCHING", "DOWNLOADING"] }
            }
        });

        if (activeRequests.length === 0) {
            return { success: true, updatedCount: 0 };
        }

        const guidIndex = await getPlexLibraryGuidIndex(true);
        let updatedCount = 0;

        // 1. Reconcile with Plex library (for Movies/TV) & Local Library (for Books/Audiobooks)
        for (const req of activeRequests) {
            if (req.mediaType === "book" || req.mediaType === "ebook" || req.mediaType === "audiobook") {
                const cleanTitle = (req.title || "").trim();
                const cleanAuthor = (req.bookAuthor || "").trim();
                const mType = req.mediaType === "audiobook" ? "audiobook" : "ebook";

                // Check if book exists in local database
                const foundBook = await prisma.book.findFirst({
                    where: {
                        title: { contains: cleanTitle },
                        ...(cleanAuthor ? { author: { contains: cleanAuthor } } : {}),
                        fileType: { not: "missing" },
                        mediaType: mType
                    }
                });

                if (foundBook) {
                    await prisma.mediaRequest.update({
                        where: { id: req.id },
                        data: {
                            status: "AVAILABLE",
                            downloadProgress: 100,
                            availableAt: new Date()
                        }
                    }).catch(() => {});
                    updatedCount++;
                }
                continue;
            }

            let matches = guidIndex.get(`tmdb:${req.mediaType}:${req.tmdbId}`);
            if ((!matches || matches.length === 0) && req.imdbId) matches = guidIndex.get(`imdb:${req.imdbId}`);
            if ((!matches || matches.length === 0) && req.tvdbId) matches = guidIndex.get(`tvdb:${req.tvdbId}`);
            if ((!matches || matches.length === 0) && req.title) {
                const norm = req.title.toLowerCase().replace(/[^a-z0-9]/g, "");
                matches = guidIndex.get(`title:${req.mediaType}:${norm}:${req.releaseYear || ""}`);
            }

            const matchList = matches || [];
            const match = req.is4k
                ? (matchList.find(m => m.is4k && (!req.isKids || m.isKidsSection)) || null)
                : (req.isKids
                    ? (matchList.find(m => m.isKidsSection) || null)
                    : (matchList.find(m => !m.isKidsSection) || matchList[0] || null));

            if (match) {
                const availUpd = await prisma.mediaRequest.updateMany({
                    where: {
                        id: req.id,
                        status: { notIn: ["AVAILABLE", "DECLINED"] }
                    },
                    data: {
                        status: "AVAILABLE",
                        downloadProgress: 100,
                        availableAt: new Date()
                    }
                });
                if (availUpd.count > 0) {
                    updatedCount++;
                    const plexUrl = match.ratingKey ? `https://app.plex.tv/desktop#!/server/${match.serverName || ""}/details?key=%2Flibrary%2Fmetadata%2F${match.ratingKey}` : undefined;
                    notifyMediaRequestEvent("AVAILABLE", req.id, { plexUrl }).catch(() => {});
                }
            }
        }

        // 2. Poll Radarr and Sonarr queues for remaining processing/downloading requests
        const remainingProcessing = await prisma.mediaRequest.findMany({
            where: { status: { in: ["PROCESSING", "DOWNLOADING", "SEARCHING", "APPROVED"] } }
        });

        if (remainingProcessing.length > 0) {
            const radarrAppsRes = await getEnabledArrInstancesInternal("radarr");
            const sonarrAppsRes = await getEnabledArrInstancesInternal("sonarr");

            const radarrApps = (radarrAppsRes.success && radarrAppsRes.data) ? radarrAppsRes.data : [];
            const sonarrApps = (sonarrAppsRes.success && sonarrAppsRes.data) ? sonarrAppsRes.data : [];

            const activeDownloadingReqIds = new Set<string>();

            // Poll Radarr Queues
            for (const app of radarrApps) {
                const queueRes = await arrApiGet(app, "/api/v3/queue?page=1&pageSize=1000");
                if (queueRes.success && queueRes.data?.records) {
                    for (const record of queueRes.data.records) {
                        const movieId = record.movieId;
                        const matchReq = remainingProcessing.find(r =>
                            r.mediaType === "movie" &&
                            r.servarrId === movieId &&
                            (!r.servarrAppId || r.servarrAppId === app.id)
                        );
                        if (matchReq) {
                            activeDownloadingReqIds.add(matchReq.id);
                            const sizeleft = record.sizeleft || 0;
                            const size = record.size || 1;
                            const progress = Math.min(99, Math.max(1, Math.round(((size - sizeleft) / size) * 100)));
                            if (matchReq.downloadProgress !== progress) {
                                await prisma.mediaRequest.update({
                                    where: { id: matchReq.id },
                                    data: { downloadProgress: progress }
                                });
                            }
                        }
                    }
                }
            }

            // Poll Sonarr Queues
            for (const app of sonarrApps) {
                const queueRes = await arrApiGet(app, "/api/v3/queue?page=1&pageSize=1000");
                if (queueRes.success && queueRes.data?.records) {
                    for (const record of queueRes.data.records) {
                        const seriesId = record.seriesId;
                        const matchReq = remainingProcessing.find(r =>
                            r.mediaType === "tv" &&
                            r.servarrId === seriesId &&
                            (!r.servarrAppId || r.servarrAppId === app.id)
                        );
                        if (matchReq) {
                            activeDownloadingReqIds.add(matchReq.id);
                            const sizeleft = record.sizeleft || 0;
                            const size = record.size || 1;
                            const progress = Math.min(99, Math.max(1, Math.round(((size - sizeleft) / size) * 100)));
                            if (matchReq.downloadProgress !== progress) {
                                await prisma.mediaRequest.update({
                                    where: { id: matchReq.id },
                                    data: { downloadProgress: progress }
                                });
                            }
                        }
                    }
                }
            }

            // Cleanly clear downloadProgress if item is no longer actively transferring in queues
            for (const req of remainingProcessing) {
                if (!activeDownloadingReqIds.has(req.id) && req.downloadProgress !== null) {
                    await prisma.mediaRequest.update({
                        where: { id: req.id },
                        data: { downloadProgress: null }
                    });
                }
            }
        }

        return { success: true, updatedCount };
    } catch (e: any) {
        return { success: false, error: e.message };
    }
}

/**
 * Synchronize request download progress from Radarr/Sonarr queues and reconcile Plex availability (User Action)
 */
export async function syncMediaRequestsQueueAndAvailabilityAction() {
    try {
        await verifyAuth();
        return await syncMediaRequestsQueueAndAvailabilityInternal();
    } catch (e: any) {
        return { success: false, error: e.message };
    }
}

/**
 * Get Seerr / Media Request settings
 */
export async function getSeerrSettingsAction() {
    try {
        await verifyAdmin();
        const settings = await prisma.settings.findFirst({ where: { id: "global" } });
        const radarrAppsRes = await getEnabledArrInstancesInternal("radarr");
        const sonarrAppsRes = await getEnabledArrInstancesInternal("sonarr");

        const radarrApps = radarrAppsRes.success && radarrAppsRes.data ? radarrAppsRes.data : [];
        const sonarrApps = sonarrAppsRes.success && sonarrAppsRes.data ? sonarrAppsRes.data : [];
        const allApps = [...radarrApps, ...sonarrApps];

        // Pre-fetch quality profiles and root folders for each enabled instance in parallel
        const appDataMap: Record<string, { profiles: Array<{ id: number; name: string }>; folders: Array<{ id: number; path: string; freeSpace?: number; freeSpaceFormatted?: string }> }> = {};
        
        await Promise.all(
            allApps.map(async (app) => {
                try {
                    const res = await getArrProfilesAndFolders(app.id);
                    if (res.success) {
                        appDataMap[app.id] = {
                            profiles: res.profiles,
                            folders: res.folders
                        };
                    }
                } catch {}
            })
        );

        return {
            success: true,
            data: {
                seerrAutoApproveAll: settings?.seerrAutoApproveAll ?? true,

                // Main Movie (1080p & 4K)
                seerrDefaultMovieAppId: settings?.seerrDefaultMovieAppId ?? null,
                seerrDefaultMovieProfileId: settings?.seerrDefaultMovieProfileId ?? null,
                seerrDefaultMovieRootFolder: settings?.seerrDefaultMovieRootFolder ?? null,
                seerrDefaultMovie4kAppId: settings?.seerrDefaultMovie4kAppId ?? null,
                seerrDefaultMovie4kProfileId: settings?.seerrDefaultMovie4kProfileId ?? null,
                seerrDefaultMovie4kRootFolder: settings?.seerrDefaultMovie4kRootFolder ?? null,

                // Main TV (1080p & 4K)
                seerrDefaultTvAppId: settings?.seerrDefaultTvAppId ?? null,
                seerrDefaultTvProfileId: settings?.seerrDefaultTvProfileId ?? null,
                seerrDefaultTvRootFolder: settings?.seerrDefaultTvRootFolder ?? null,
                seerrDefaultTv4kAppId: settings?.seerrDefaultTv4kAppId ?? null,
                seerrDefaultTv4kProfileId: settings?.seerrDefaultTv4kProfileId ?? null,
                seerrDefaultTv4kRootFolder: settings?.seerrDefaultTv4kRootFolder ?? null,

                seerrQuotaMovies: settings?.seerrQuotaMovies ?? 10,
                seerrQuotaTv: settings?.seerrQuotaTv ?? 10,
                seerrQuotaDays: settings?.seerrQuotaDays ?? 7,
                seerrNotificationOnAvailable: settings?.seerrNotificationOnAvailable ?? true,

                // Full Accounts Settings
                seerrFullAutoApprove: settings?.seerrFullAutoApprove ?? true,
                seerrFullUnlimited: settings?.seerrFullUnlimited ?? true,
                seerrFullQuotaMovies: settings?.seerrFullQuotaMovies ?? 0,
                seerrFullQuotaTv: settings?.seerrFullQuotaTv ?? 0,
                seerrFullQuotaDays: settings?.seerrFullQuotaDays ?? 7,

                // Trial Accounts Settings
                seerrTrialAutoApprove: settings?.seerrTrialAutoApprove ?? false,
                seerrTrialQuotaMovies: settings?.seerrTrialQuotaMovies ?? 3,
                seerrTrialQuotaTv: settings?.seerrTrialQuotaTv ?? 3,

                // Kids Section & Routing Settings (1080p & 4K)
                seerrKidsAutoApprovePg: settings?.seerrKidsAutoApprovePg ?? true,
                seerrKidsRequireApprovalPg13: settings?.seerrKidsRequireApprovalPg13 ?? true,
                seerrKidsMovieAppId: settings?.seerrKidsMovieAppId ?? null,
                seerrKidsMovieProfileId: settings?.seerrKidsMovieProfileId ?? null,
                seerrKidsMovieRootFolder: settings?.seerrKidsMovieRootFolder ?? null,
                seerrKidsMovie4kAppId: settings?.seerrKidsMovie4kAppId ?? null,
                seerrKidsMovie4kProfileId: settings?.seerrKidsMovie4kProfileId ?? null,
                seerrKidsMovie4kRootFolder: settings?.seerrKidsMovie4kRootFolder ?? null,
                seerrKidsTvAppId: settings?.seerrKidsTvAppId ?? null,
                seerrKidsTvProfileId: settings?.seerrKidsTvProfileId ?? null,
                seerrKidsTvRootFolder: settings?.seerrKidsTvRootFolder ?? null,
                seerrKidsTv4kAppId: settings?.seerrKidsTv4kAppId ?? null,
                seerrKidsTv4kProfileId: settings?.seerrKidsTv4kProfileId ?? null,
                seerrKidsTv4kRootFolder: settings?.seerrKidsTv4kRootFolder ?? null,

                // Dual 4K + 1080p Ingestion
                seerrAutoDual1080pFor4k: settings?.seerrAutoDual1080pFor4k ?? true,

                // Seerr Discord Webhook Notification Settings
                seerrDiscordWebhookUrl: settings?.seerrDiscordWebhookUrl ?? null,
                seerrDiscordBotUsername: settings?.seerrDiscordBotUsername ?? "DomsHomeLab",
                seerrDiscordBotAvatarUrl: settings?.seerrDiscordBotAvatarUrl ?? null,
                seerrDiscordNotifyPending: settings?.seerrDiscordNotifyPending ?? true,
                seerrDiscordNotifyAutoApproved: settings?.seerrDiscordNotifyAutoApproved ?? true,
                seerrDiscordNotifyApproved: settings?.seerrDiscordNotifyApproved ?? true,
                seerrDiscordNotifyDeclined: settings?.seerrDiscordNotifyDeclined ?? true,
                seerrDiscordNotifyAvailable: settings?.seerrDiscordNotifyAvailable ?? true,
                seerrDiscordNotifyFailed: settings?.seerrDiscordNotifyFailed ?? true,

                // Seerr Email Notification Settings
                seerrEmailNotifyAdminNewRequest: settings?.seerrEmailNotifyAdminNewRequest ?? true,
                seerrEmailNotifyUserAutoApproved: settings?.seerrEmailNotifyUserAutoApproved ?? false,
                seerrEmailNotifyUserApproved: settings?.seerrEmailNotifyUserApproved ?? true,
                seerrEmailNotifyUserDeclined: settings?.seerrEmailNotifyUserDeclined ?? true,
                seerrEmailNotifyUserAvailable: settings?.seerrEmailNotifyUserAvailable ?? true,
                seerrEmailNotifyUserFailed: settings?.seerrEmailNotifyUserFailed ?? true,

                radarrApps,
                sonarrApps,
                appDataMap
            }
        };
    } catch (e: any) {
        return { success: false, error: e.message };
    }
}

/**
 * Fetch profiles and folders dynamically for a specific Arr app
 */
export async function getArrAppProfilesAndFoldersAction(appId: string) {
    try {
        await verifyAdmin();
        return await getArrProfilesAndFolders(appId);
    } catch (e: any) {
        return { success: false, error: e.message, profiles: [], folders: [] };
    }
}

/**
 * Test Discord Webhook connectivity with a rich sample embed
 */
export async function testSeerrDiscordWebhookAction(webhookUrl: string, botUsername?: string, botAvatarUrl?: string) {
    try {
        await verifyAdmin();
        return await sendTestSeerrDiscordWebhook(webhookUrl, botUsername, botAvatarUrl);
    } catch (e: any) {
        return { success: false, error: e.message };
    }
}

/**
 * Update Seerr / Media Request settings
 */
export async function updateSeerrSettingsAction(payload: {
    seerrAutoApproveAll?: boolean;
    seerrDefaultMovieAppId?: string | null;
    seerrDefaultMovieProfileId?: number | null;
    seerrDefaultMovieRootFolder?: string | null;
    seerrDefaultMovie4kAppId?: string | null;
    seerrDefaultMovie4kProfileId?: number | null;
    seerrDefaultMovie4kRootFolder?: string | null;
    seerrDefaultTvAppId?: string | null;
    seerrDefaultTvProfileId?: number | null;
    seerrDefaultTvRootFolder?: string | null;
    seerrDefaultTv4kAppId?: string | null;
    seerrDefaultTv4kProfileId?: number | null;
    seerrDefaultTv4kRootFolder?: string | null;
    seerrQuotaMovies?: number;
    seerrQuotaTv?: number;
    seerrQuotaDays?: number;
    seerrNotificationOnAvailable?: boolean;

    // Full Accounts Settings
    seerrFullAutoApprove?: boolean;
    seerrFullUnlimited?: boolean;
    seerrFullQuotaMovies?: number;
    seerrFullQuotaTv?: number;
    seerrFullQuotaDays?: number;

    // Trial Accounts Settings
    seerrTrialAutoApprove?: boolean;
    seerrTrialQuotaMovies?: number;
    seerrTrialQuotaTv?: number;

    // Kids Section & Routing Settings
    seerrKidsAutoApprovePg?: boolean;
    seerrKidsRequireApprovalPg13?: boolean;
    seerrKidsMovieAppId?: string | null;
    seerrKidsMovieProfileId?: number | null;
    seerrKidsMovieRootFolder?: string | null;
    seerrKidsMovie4kAppId?: string | null;
    seerrKidsMovie4kProfileId?: number | null;
    seerrKidsMovie4kRootFolder?: string | null;
    seerrKidsTvAppId?: string | null;
    seerrKidsTvProfileId?: number | null;
    seerrKidsTvRootFolder?: string | null;
    seerrKidsTv4kAppId?: string | null;
    seerrKidsTv4kProfileId?: number | null;
    seerrKidsTv4kRootFolder?: string | null;

    // Dual 4K + 1080p Ingestion
    seerrAutoDual1080pFor4k?: boolean;

    // Seerr Discord Webhook Notification Settings
    seerrDiscordWebhookUrl?: string | null;
    seerrDiscordBotUsername?: string | null;
    seerrDiscordBotAvatarUrl?: string | null;
    seerrDiscordNotifyPending?: boolean;
    seerrDiscordNotifyAutoApproved?: boolean;
    seerrDiscordNotifyApproved?: boolean;
    seerrDiscordNotifyDeclined?: boolean;
    seerrDiscordNotifyAvailable?: boolean;
    seerrDiscordNotifyFailed?: boolean;

    // Seerr Email Notification Settings
    seerrEmailNotifyAdminNewRequest?: boolean;
    seerrEmailNotifyUserAutoApproved?: boolean;
    seerrEmailNotifyUserApproved?: boolean;
    seerrEmailNotifyUserDeclined?: boolean;
    seerrEmailNotifyUserAvailable?: boolean;
    seerrEmailNotifyUserFailed?: boolean;
}) {
    try {
        await verifyAdmin();
        const cleanedPayload: any = { ...payload };
        for (const [key, val] of Object.entries(cleanedPayload)) {
            if (val === "none" || val === "") {
                cleanedPayload[key] = null;
            }
        }
        await prisma.settings.upsert({
            where: { id: "global" },
            update: cleanedPayload,
            create: {
                id: "global",
                ...cleanedPayload
            }
        });
        return { success: true, message: "Media request settings updated successfully." };
    } catch (e: any) {
        return { success: false, error: e.message };
    }
}
