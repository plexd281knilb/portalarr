import prisma from "@/lib/prisma";
import { decryptData } from "@/lib/encryption";
import { getAppUrl } from "@/lib/app-url";
import { renderEmailTemplate } from "@/lib/email-templates";
import { 
    MediaStreamInspection, 
    AudioTrackInfo, 
    SubtitleTrackInfo, 
    MediaFilePart, 
    AgentActionReport 
} from "@/lib/ai-server-assistant-types";
import { 
    checkAgentRateLimit, 
    recordAgentGrabAction, 
    validateMediaReleaseCandidate, 
    logAgentEvent 
} from "@/lib/ai-agent-guardrails";
import { getPlexServers } from "@/lib/plex";
import { searchPlexLibraryItems, inspectPlexMediaItemFull, deleteMediaFromPlexServer, type PlexMediaStreamInfo } from "@/lib/curation/plex-analyzer";
import { getEnabledArrInstancesInternal, arrApiGet, arrApiPost, arrApiPut, arrApiDelete } from "@/lib/arr-client";
export { validateMediaReleaseCandidate } from "@/lib/ai-agent-guardrails";

/**
 * Strips conversational filler, intent verbs, and noise to extract canonical title and year.
 * e.g. "The Sandlot is in Spanish only" -> "The Sandlot"
 * e.g. "Why is Gladiator (2000) buffering" -> "Gladiator" (year: 2000)
 */
export interface MediaSearchContext {
    lastTitle?: string;
    lastYear?: number;
    lastSeason?: number;
    lastEpisode?: number;
    lastServer?: string;
    lastWasPlaybackTest?: boolean;
}

export interface CleanedMediaQuery {
    title: string;
    year?: number;
    season?: number;
    episode?: number;
    targetServer?: string;
    rawCleaned: string;
    isPlaybackTest?: boolean;
    isPronoun?: boolean;
}

/**
 * Strips conversational filler, test intent verbs, server names, and noise to extract canonical title and year.
 * e.g. "test to make sure the sandlot runs on the main Plex server" -> "The Sandlot", targetServer: "main"
 * e.g. "can you test it on the main server?" (with context of The Sandlot) -> "The Sandlot", targetServer: "main"
 * e.g. "no the sandlot" (with context of main server test) -> "The Sandlot", targetServer: "main"
 */
export function cleanMediaSearchQuery(rawQuery: string, context?: MediaSearchContext): CleanedMediaQuery {
    let clean = (rawQuery || "").trim();

    // 0. Detect sentence / clause boundary where problem description follows
    // e.g. "Street Fighter 2026. Reds to be redownloaded. A Chinese copy is currently downloaded so has Asian subtitles"
    const sentenceSplit = clean.split(/\s*(?:[\.\!\?\;\n]+|\s+-\s+)\s*/);
    if (sentenceSplit.length > 1) {
        const first = sentenceSplit[0].trim();
        const remainder = sentenceSplit.slice(1).join(" ").trim();
        const isProblemExplanation = /\b(needs?|reds?|redownload|re-download|download|chinese|asian|korean|spanish|foreign|subtitles?|hardcoded|hc|audio|track|copy|version|wrong|broken|corrupt|plays?|runs?|buffering)\b/i.test(remainder);
        if (isProblemExplanation && first.length > 1) {
            clean = first;
        }
    }

    // 0.25 Extract explicit quoted media title when diagnosing a live stream (e.g. Diagnose my current stream of "The Grinch" playing on SHIELD)
    const quotedStreamTitleMatch = rawQuery.match(/(?:current|active|direct\s*play|transcod\w+)?\s*stream\s+(?:of|for)\s+["'“”]([^"'“”]{2,120})["'“”]/i);
    if (quotedStreamTitleMatch?.[1]) {
        clean = quotedStreamTitleMatch[1].trim();
    }

    // 0. Detect if this is an explicit conversational correction e.g. "no the sandlot", "actually the sandlot"
    const hasCorrectionPrefix = /^(no\s*,?\s*|actually\s*,?\s*|i\s+meant\s+|sorry\s*,?\s*|try\s+|switch\s+to\s+|check\s+out\s+)/i.test(clean);
    clean = clean.replace(/^(no\s*,?\s*|actually\s*,?\s*|i\s+meant\s+|sorry\s*,?\s*|try\s+|switch\s+to\s+|check\s+out\s+)/i, "").trim();

    // Detect if this is a playback test / verification query
    let isPlaybackTest = /\b(test|verify|check|make sure|see if|can play|does play|will play|playable|runs?|plays?|working)\b/i.test(rawQuery) || Boolean(hasCorrectionPrefix && context?.lastWasPlaybackTest);

    // 0.5 Extract Season and Episode if present e.g. "Season 2 Episode 5", "S02E05", "s2 ep 5", "Season 2", "Episode 5"
    let extractedSeason: number | undefined;
    let extractedEpisode: number | undefined;

    const seCombinedMatch = clean.match(/\b[sS](\d{1,2})\s*[eE](\d{1,3})\b/);
    if (seCombinedMatch) {
        extractedSeason = parseInt(seCombinedMatch[1], 10);
        extractedEpisode = parseInt(seCombinedMatch[2], 10);
        clean = clean.replace(seCombinedMatch[0], " ");
    } else {
        const fullSeasonEpMatch = clean.match(/\b(?:season|s)\s*(\d{1,2})\s*[, -]?\s*(?:episode|ep|e)\s*(\d{1,3})\b/i);
        if (fullSeasonEpMatch) {
            extractedSeason = parseInt(fullSeasonEpMatch[1], 10);
            extractedEpisode = parseInt(fullSeasonEpMatch[2], 10);
            clean = clean.replace(fullSeasonEpMatch[0], " ");
        } else {
            const seasonOnlyMatch = clean.match(/\b(?:season|s)\s*(\d{1,2})\b/i);
            if (seasonOnlyMatch) {
                extractedSeason = parseInt(seasonOnlyMatch[1], 10);
                clean = clean.replace(seasonOnlyMatch[0], " ");
            }
            const episodeOnlyMatch = clean.match(/\b(?:episode|ep|e)\s*(\d{1,3})\b/i);
            if (episodeOnlyMatch) {
                extractedEpisode = parseInt(episodeOnlyMatch[1], 10);
                clean = clean.replace(episodeOnlyMatch[0], " ");
            }
        }
    }

    // 1. Extract year if present in parentheses e.g. (1993) or (2020)
    let extractedYear: number | undefined;
    const yearParenMatch = clean.match(/\s*\(\s*(19\d\d|20\d\d)\s*\)\s*/);
    if (yearParenMatch) {
        extractedYear = parseInt(yearParenMatch[1], 10);
        clean = clean.replace(yearParenMatch[0], " ");
    } else {
        const yearStandaloneMatch = clean.match(/\b(19\d\d|20\d\d)\b/);
        if (yearStandaloneMatch) {
            extractedYear = parseInt(yearStandaloneMatch[1], 10);
            clean = clean.replace(yearStandaloneMatch[0], " ");
        }
    }

    // 2. Detect target server if user specified one (e.g. "on the main Plex server", "on kids server", "on backup", "on main")
    let targetServer: string | undefined;
    const serverMatch = clean.match(/\b(on|in|for|about|to)\s+(the\s+)?(main|primary|backup|kids?|living\s*room)(\s*(plex)?\s*(server)?)?\b/i) ||
                        clean.match(/\b(the\s+)?(main|primary|backup|kids?|living\s*room)\s+(plex\s+)?server\b/i);
    if (serverMatch) {
        let rawSrv = (serverMatch[3] || serverMatch[2] || "").toLowerCase().trim();
        if (rawSrv === "kid") rawSrv = "kids";
        if (rawSrv === "primary") rawSrv = "main";
        targetServer = rawSrv;
        clean = clean.replace(serverMatch[0], " ");
    }

    // Strip surrounding punctuation (e.g. trailing question mark)
    clean = clean.replace(/[?.,!":;]+$/g, "").trim();

    // 3. Strip leading polite phrases, question words, and intent phrases
    const leadingPatterns = [
        /^(can you|could you|would you|will you|can we|could we)(\s+please)?\s+/i,
        /^(please\s+)?(run|execute|perform)\s+(a\s+)?(quick\s+)?(playback|stream|server|file)?\s*test\s+(on|for|of)?\s+/i,
        /^(please\s+)?(review|analyze|diagnose|inspect|check)\s+(my\s+|the\s+)?(current\s+|active\s+)?(direct\s+play\s+|transcoding\s+|live\s+)?streams?\s+(of|for)\s+/i,
        /^(please\s+)?(test|check|verify|see|diagnose|inspect|probe|try|run|review|analyze)\s+(playback\s+(of|for)|streaming\s+(of|for)|stream\s+(of|for)|to\s+make\s+sure(\s+that)?|if|whether|that|it|this|out)?\s*/i,
        /^(make\s+sure(\s+that)?)\s+/i,
        /^(how\s+about|what\s+about)\s+/i,
        /^(please\s+)?(redownload|re-download|download|grab|search for|replace|fix)\s+/i,
        /^(why is|why does|how do i|how come|is|does|can)\s+/i,
        /^(the movie|the film|the show|the tv show|the episode|the series|the book)\s+/i,
        /^(movie|film|show|series)\s+/i
    ];

    let changed = true;
    while (changed) {
        changed = false;
        for (const pattern of leadingPatterns) {
            const next = clean.replace(pattern, "").trim();
            if (next !== clean) {
                clean = next;
                changed = true;
            }
        }
    }

    // 4. Strip trailing intent phrases, condition phrases, server phrases
    const trailingPatterns = [
        /\s+on\s+(the\s+)?(main|primary|backup|kids?|living\s*room)?\s*(plex)?\s*(server)?$/i,
        /\s+playing\s+on\s+.+$/i,
        /\s+on\s+plex$/i,
        /\s+on\s+server$/i,
        /\s+in\s+plex$/i,
        /\s+runs?\s+fine$/i,
        /\s+runs?$/i,
        /\s+plays?\s+fine$/i,
        /\s+plays?$/i,
        /\s+works?\s+fine$/i,
        /\s+works?$/i,
        /\s+is\s+(playing|running|working)(\s+fine)?$/i,
        /\s+can\s+(play|stream|run)$/i,
        /\s+is\s+playable$/i,
        /\s+for\s+playback\s+issues$/i,
        /\s+for\s+playback$/i,
        /\s+for\s+issues$/i,
        /\s+for\s+streaming$/i,
        /\s+playback\s+test$/i,
        /\s+playback$/i,
        /\s+(is in spanish only|in spanish only|only in spanish|spanish only|in spanish|only spanish)$/i,
        /\s+(has no english audio|no english audio|missing english audio|missing english|no english|english audio missing)$/i,
        /\s+(is not playing|is not working|isn't working|does not work|doesn't work|wont play|won't play|not working|is broken|corrupted|buffering|stuttering)$/i,
        /\s+(is|are|was|were)$/i
    ];

    changed = true;
    while (changed) {
        changed = false;
        for (const pattern of trailingPatterns) {
            const next = clean.replace(pattern, "").trim();
            if (next !== clean) {
                clean = next;
                changed = true;
            }
        }
    }

    // Clean remaining punctuation and whitespace
    clean = clean.replace(/[?.,!":;]/g, " ").replace(/\s+/g, " ").trim();

    // 4.5 Detect system-wide infrastructure queries, playback probes, and general troubleshooting questions that do not name a movie
    const lowerClean = clean.toLowerCase();
    const isSystemOrProbePhrase = 
        /\b(is\s+)?plex\s+working\b/i.test(lowerClean) ||
        /\b(is\s+)?(the\s+)?server\s+(working|online|up|down)\b/i.test(lowerClean) ||
        /\b(disk\s+access|synthetic\s+playback|playback\s+probe)\b/i.test(lowerClean) ||
        /\b(all\s+servers|each\s+server|media\s+servers|across\s+all)\b/i.test(lowerClean) ||
        /\b(servers?\s*(online|status|health))\b/i.test(lowerClean) ||
        /\b(what|which)\s+servers\b/i.test(lowerClean) ||
        /\b(direct\s+play\s+vs\s+transcoding|100%?\s+direct\s+play)\b/i.test(lowerClean) ||
        /\b(stream\s+buffering|why\s+is\s+my\s+stream\s+buffering)\b/i.test(lowerClean) ||
        /\b(roku\s+giving\s+an\s+error|quality\s+is\s+too\s+low)\b/i.test(lowerClean);

    if (isSystemOrProbePhrase) {
        return {
            title: "",
            year: undefined,
            targetServer,
            rawCleaned: "",
            isPlaybackTest: false,
            isPronoun: false
        };
    }

    // 5. Detect and resolve pronouns and action verbs (e.g. "it", "that", "this", "test", "test it")
    const PRONOUN_TERMS = new Set([
        "it", "that", "this", "them",
        "the movie", "the film", "the show", "the tv show", "the series",
        "the media", "the file", "the video", "the stream", "the track"
    ]);

    const INVALID_TITLES = new Set([
        "test it", "check it", "verify it", "probe it", "play it", "stream it", "run it",
        "it", "that", "this", "them",
        "test", "check", "verify", "diagnose", "inspect", "probe", "try", "run", "play"
    ]);

    const isPronounOrVerb = 
        PRONOUN_TERMS.has(clean.toLowerCase().trim()) ||
        INVALID_TITLES.has(clean.toLowerCase().trim()) ||
        /^(test|check|verify|inspect|diagnose|probe|play|stream)\s*(it|this|that)?$/i.test(clean.trim());

    if (isPronounOrVerb) {
        isPlaybackTest = true;
        clean = "";
    }

    // 6. Context Resolution: inherit from previous conversational turns
    if (context) {
        if ((!clean || isPronounOrVerb) && context.lastTitle) {
            clean = context.lastTitle;
            if (!extractedYear && context.lastYear) {
                extractedYear = context.lastYear;
            }
            if (extractedSeason === undefined && context.lastSeason !== undefined) {
                extractedSeason = context.lastSeason;
            }
            if (extractedEpisode === undefined && context.lastEpisode !== undefined) {
                extractedEpisode = context.lastEpisode;
            }
            isPlaybackTest = true;
        }

        // If targetServer was not specified in the current query, inherit from previous context if this is a follow-up/correction
        if (!targetServer && context.lastServer && (hasCorrectionPrefix || isPronounOrVerb || context.lastWasPlaybackTest)) {
            targetServer = context.lastServer;
        }

        if (context.lastWasPlaybackTest) {
            isPlaybackTest = true;
        }
    }

    // Capitalize properly if lowercased
    let finalTitle = clean;
    if (finalTitle.length > 0) {
        finalTitle = finalTitle.split(" ").map(w => {
            const lower = w.toLowerCase();
            if (["a", "an", "the", "and", "or", "of", "in", "on", "at", "to", "for", "with"].includes(lower)) {
                return lower;
            }
            return lower.charAt(0).toUpperCase() + lower.slice(1);
        }).join(" ");
        finalTitle = finalTitle.charAt(0).toUpperCase() + finalTitle.slice(1);
    }

    return {
        title: finalTitle,
        year: extractedYear,
        season: extractedSeason,
        episode: extractedEpisode,
        targetServer,
        rawCleaned: clean,
        isPlaybackTest,
        isPronoun: isPronounOrVerb
    };
}

/**
 * Generates common title variations to maximize matching against Plex, Sonarr, and TMDb:
 * - Handling acronyms / initials with and without dots (e.g. "Rj Decker" <-> "R.J. Decker" <-> "RJ Decker")
 * - Adding and removing leading "The "
 * - Stripping internal punctuation (colons, hyphens, apostrophes)
 */
export function getFuzzyTitleVariants(title: string): string[] {
    const variants = new Set<string>();
    const trimmed = (title || "").trim();
    if (!trimmed) return [];

    variants.add(trimmed);

    // Initial dots e.g. "Rj Decker" -> "R.J. Decker"
    const dottedInitials = trimmed.replace(/\b([A-Za-z])([A-Za-z])\b/g, (_match, p1, p2) => {
        return `${p1.toUpperCase()}.${p2.toUpperCase()}.`;
    });
    if (dottedInitials !== trimmed) {
        variants.add(dottedInitials);
    }

    // Strip dots from initials e.g. "R.J. Decker" -> "RJ Decker" and "Rj Decker"
    const noDots = trimmed.replace(/([A-Za-z])\.([A-Za-z])\./g, "$1$2");
    if (noDots !== trimmed) {
        variants.add(noDots);
        variants.add(noDots.split(" ").map(w => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase()).join(" "));
    }

    // Add or remove leading "The "
    if (/^The\s+/i.test(trimmed)) {
        variants.add(trimmed.replace(/^The\s+/i, "").trim());
    } else {
        variants.add("The " + trimmed);
    }

    // Clean punctuation
    const cleanPunct = trimmed.replace(/['".,:\-_/\\()]/g, " ").replace(/\s+/g, " ").trim();
    if (cleanPunct !== trimmed) {
        variants.add(cleanPunct);
    }

    return Array.from(variants).filter(v => v.length > 0);
}

/**
 * Robust title matching comparing alphanumeric tokens, ignoring punctuation, case, and leading "The".
 */
export function isMediaTitleMatch(candidate: string, query: string): boolean {
    const normalize = (s: string) => (s || "").toLowerCase().replace(/^(the|a|an)\s+/i, "").replace(/[^a-z0-9]/g, "").trim();
    const a = normalize(candidate);
    const b = normalize(query);
    if (!a || !b) return false;
    if (a === b) return true;

    // Word token exact and prefix comparisons
    const wordsA = (candidate || "").toLowerCase().replace(/[^a-z0-9\s]/g, " ").split(/\s+/).filter(w => w.length > 0 && !["the", "a", "an"].includes(w));
    const wordsB = (query || "").toLowerCase().replace(/[^a-z0-9\s]/g, " ").split(/\s+/).filter(w => w.length > 0 && !["the", "a", "an"].includes(w));
    if (wordsA.length > 0 && wordsB.length > 0) {
        const strA = wordsA.join(" ");
        const strB = wordsB.join(" ");
        if (strA === strB) return true;
        if (wordsA.length >= wordsB.length && wordsB.length >= 2) {
            if (strA.startsWith(strB)) return true;
        }
    }
    return false;
}

export interface PlaybackProbeResult {
    canPlay: boolean;
    httpStatus: number;
    bytesRead: number;
    latencyMs: number;
    testedPartFile?: string;
    error?: string;
}

/**
 * Performs an active byte-range probe on a specific Plex media part to verify physical disk readability.
 */
export async function probePlexPartStreaming(
    serverUrl: string,
    token: string,
    part: any
): Promise<PlaybackProbeResult> {
    const partKey = (part as any)?.key || (part?.id ? `/library/parts/${part.id}` : null);
    if (!partKey) {
        return {
            canPlay: false,
            httpStatus: 0,
            bytesRead: 0,
            latencyMs: 0,
            testedPartFile: part?.file ? part.file.split(/[/\\]/).pop() : part?.container,
            error: "No part key available on Plex media file"
        };
    }
    const cleanUrl = serverUrl.replace(/\/+$/, "");
    const testUrl = `${cleanUrl}${partKey.startsWith("/") ? partKey : "/" + partKey}`;
    const pStart = Date.now();
    try {
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 3500);
        const rangeRes = await fetch(testUrl, {
            headers: {
                "X-Plex-Token": token,
                "X-Plex-Client-Identifier": "portalarr-ai-playback-probe",
                Range: "bytes=0-65535"
            },
            signal: controller.signal
        });
        clearTimeout(timeoutId);
        const latencyMs = Date.now() - pStart;
        const canPlay = rangeRes.status === 200 || rangeRes.status === 206;
        let bytesRead = 0;
        if (canPlay) {
            const buf = await rangeRes.arrayBuffer().catch(() => new ArrayBuffer(0));
            bytesRead = buf.byteLength || 65536;
        }
        return {
            canPlay,
            httpStatus: rangeRes.status,
            bytesRead,
            latencyMs,
            testedPartFile: part.file ? part.file.split(/[/\\]/).pop() : part.container,
            error: canPlay ? undefined : `Plex streaming endpoint returned HTTP ${rangeRes.status}`
        };
    } catch (pErr: any) {
        return {
            canPlay: false,
            httpStatus: 0,
            bytesRead: 0,
            latencyMs: Date.now() - pStart,
            testedPartFile: part.file ? part.file.split(/[/\\]/).pop() : part.container,
            error: pErr.name === "AbortError" ? "Storage read timed out (exceeded 3.5s)" : pErr.message || "Failed to stream media part from storage"
        };
    }
}

/**
 * Inspects a media file's audio, video, and subtitle streams via Direct Plex API,
 * and performs an active byte-range playback probe on the physical disk file.
 */
export async function inspectMediaStreams(
    rawQuery: string,
    user?: any,
    targetServerName?: string,
    targetYear?: number,
    targetSeason?: number,
    targetEpisode?: number
): Promise<MediaStreamInspection> {
    const cleaned = cleanMediaSearchQuery(rawQuery);
    const searchTitle = cleaned.title || rawQuery;
    const year = targetYear || cleaned.year;
    const season = targetSeason !== undefined ? targetSeason : cleaned.season;
    const episode = targetEpisode !== undefined ? targetEpisode : cleaned.episode;
    const serverPref = targetServerName || cleaned.targetServer;

    logAgentEvent("INFO", `Inspecting media streams for title "${searchTitle}"`, { 
        user: user?.username, 
        year,
        season,
        episode,
        targetServer: serverPref 
    });

    const settings = await prisma.settings.findFirst({ where: { id: "global" } }).catch(() => null);
    let token = "";
    if (settings?.mainPlexToken) {
        try {
            token = decryptData(settings.mainPlexToken);
        } catch (e) {}
    }
    if (!token) {
        // Fallback: check any PlexServer configured with an encrypted token
        const plexServersWithToken = await prisma.plexServer.findMany({ where: { token: { not: null } } }).catch(() => []);
        for (const ps of plexServersWithToken) {
            if (ps.token) {
                try {
                    token = decryptData(ps.token);
                    if (token) break;
                } catch (e) {}
            }
        }
    }

    if (!token) {
        return {
            mediaType: season !== undefined || episode !== undefined ? "episode" : "unknown",
            title: searchTitle,
            year: year ? String(year) : undefined,
            files: [],
            audioTracks: [],
            subtitleTracks: [],
            hasEnglishAudio: false,
            hasSpanishAudio: false,
            hasEnglishSubtitles: false,
            verdict: "NOT_IN_LIBRARY",
            diagnosisSummary: "Plex Server token is not configured. Cannot inspect container streams."
        };
    }

    // 1. Resolve candidate title variations (initials with dots, stripped dots, punctuation variants)
    const titlesToTrySet = new Set<string>();
    for (const v of getFuzzyTitleVariants(searchTitle)) {
        titlesToTrySet.add(v);
    }

    // 1.5 TMDb TV & Movie canonical title lookup
    try {
        const { searchTmdbTv, searchTmdbMovie } = await import("@/lib/curation/tmdb");
        if (season !== undefined || episode !== undefined) {
            const tvRes = await searchTmdbTv(searchTitle, year);
            if (tvRes && tvRes.length > 0 && tvRes[0].title) {
                for (const v of getFuzzyTitleVariants(tvRes[0].title)) titlesToTrySet.add(v);
            }
        } else {
            const [tvRes, movieRes] = await Promise.allSettled([
                searchTmdbTv(searchTitle, year),
                searchTmdbMovie(searchTitle, year)
            ]);
            if (tvRes.status === "fulfilled" && tvRes.value?.[0]?.title) {
                for (const v of getFuzzyTitleVariants(tvRes.value[0].title)) titlesToTrySet.add(v);
            }
            if (movieRes.status === "fulfilled" && movieRes.value?.[0]?.title) {
                for (const v of getFuzzyTitleVariants(movieRes.value[0].title)) titlesToTrySet.add(v);
            }
        }
    } catch (e) {}

    // 1.8 Check connected Sonarr instances for exact monitored series title
    try {
        const { getEnabledArrInstancesInternal, arrApiGet } = await import("@/lib/arr-client");
        if (season !== undefined || episode !== undefined) {
            const sonarrApps = await getEnabledArrInstancesInternal("sonarr");
            if (sonarrApps.success && Array.isArray(sonarrApps.data)) {
                const cleanQueryAlnum = searchTitle.toLowerCase().replace(/[^a-z0-9]/g, "");
                for (const app of sonarrApps.data) {
                    const seriesRes = await arrApiGet(app, "/api/v3/series");
                    if (seriesRes.success && Array.isArray(seriesRes.data)) {
                        const matched = seriesRes.data.find((s: any) => {
                            const sClean = (s.cleanTitle || s.title || "").toLowerCase().replace(/[^a-z0-9]/g, "");
                            return sClean === cleanQueryAlnum || sClean.includes(cleanQueryAlnum) || cleanQueryAlnum.includes(sClean);
                        });
                        if (matched && matched.title) {
                            for (const v of getFuzzyTitleVariants(matched.title)) titlesToTrySet.add(v);
                            break;
                        }
                    }
                }
            }
        }
    } catch (e) {}

    const titlesToTry = Array.from(titlesToTrySet);

    // Locate active Plex Media Servers
    let servers: any[] = [];
    try {
        servers = await getPlexServers(token);
    } catch (e) {}

    // Add mainPlexUrl if configured and not present in servers
    if (settings?.mainPlexUrl) {
        const cleanMain = settings.mainPlexUrl.replace(/\/+$/, "");
        const alreadyHas = servers.some(s => s.connections?.some((c: any) => c.uri.startsWith(cleanMain)));
        if (!alreadyHas) {
            servers.unshift({
                name: "Main Plex Server",
                accessToken: token,
                connections: [{ uri: cleanMain, local: true, relay: false }]
            });
        }
    }

    // Sort servers if user requested a specific server (e.g. "main", "kids", "backup")
    if (serverPref) {
        const lowerPref = serverPref.toLowerCase();
        servers.sort((a, b) => {
            const aMatch = (a.name || "").toLowerCase().includes(lowerPref);
            const bMatch = (b.name || "").toLowerCase().includes(lowerPref);
            if (aMatch && !bMatch) return -1;
            if (!aMatch && bMatch) return 1;
            return 0;
        });
    }

    let matchedItem: any = null;
    let matchedDetails: any = null;
    let matchedPlaybackResult: PlaybackProbeResult | undefined = undefined;
    let matchedServerUrl = "";
    let matchedToken = token;
    let matchedServerName = "Main Plex Server";

    let fallbackCandidate: any = null;
    let fallbackDetails: any = null;
    let fallbackPlaybackResult: PlaybackProbeResult | undefined = undefined;
    let fallbackServerUrl = "";
    let fallbackToken = token;
    let fallbackServerName = "Main Plex Server";

    // Search across candidate servers using fast non-blocking connection probes
    for (const srv of servers) {
        const srvToken = srv.accessToken || token;
        const connections = srv.connections || [];

        // Prioritize local connections first, direct remote second, relay last
        const sortedConns = [...connections].sort((a, b) => {
            if (a.local && !b.local) return -1;
            if (!a.local && b.local) return 1;
            if (!a.relay && b.relay) return -1;
            if (a.relay && !b.relay) return 1;
            return 0;
        });

        // 1. Probe for the first responsive connection on this server with a fast 1500ms ping
        let activeUri = "";
        for (const conn of sortedConns) {
            const cleanUri = conn.uri.replace(/\/+$/, "");
            try {
                const controller = new AbortController();
                const timeoutId = setTimeout(() => controller.abort(), 1500);
                const pingRes = await fetch(`${cleanUri}/identity`, {
                    headers: {
                        Accept: "application/json",
                        "X-Plex-Token": srvToken,
                        "X-Plex-Client-Identifier": "portalarr-ai-diagnostics"
                    },
                    signal: controller.signal,
                    cache: "no-store"
                });
                clearTimeout(timeoutId);
                if (pingRes.ok) {
                    activeUri = cleanUri;
                    break;
                }
            } catch (e) {}
        }

        if (!activeUri) {
            // Server has no responsive connections, skip without blocking
            continue;
        }

        // 2. Query Plex on the verified active connection across candidate title variations
        for (const qTitle of titlesToTry) {
            let results: PlexMediaStreamInfo[] = [];
            try {
                results = await searchPlexLibraryItems(activeUri, srvToken, qTitle, undefined, 25);
            } catch (e) {}

            if (results && results.length > 0) {
                // If TV show episode is requested (season and/or episode specified)
                if (season !== undefined) {
                    const matchedShows = results.filter(r => r.type === "show" && isMediaTitleMatch(r.title, qTitle));
                    for (const matchedShow of matchedShows) {
                        try {
                            const seasonsRes = await fetch(`${activeUri}/library/metadata/${matchedShow.ratingKey}/children`, {
                                headers: { Accept: "application/json", "X-Plex-Token": srvToken },
                                signal: AbortSignal.timeout(4000),
                                cache: "no-store"
                            });
                            if (seasonsRes.ok) {
                                const seasonsData = await seasonsRes.json();
                                const seasonsList = seasonsData.MediaContainer?.Metadata || [];
                                const targetSeason = seasonsList.find((sn: any) => sn.index === season);
                                if (targetSeason) {
                                    const epRes = await fetch(`${activeUri}/library/metadata/${targetSeason.ratingKey}/children`, {
                                        headers: { Accept: "application/json", "X-Plex-Token": srvToken },
                                        signal: AbortSignal.timeout(4000),
                                        cache: "no-store"
                                    });
                                    if (epRes.ok) {
                                        const epData = await epRes.json();
                                        const epList = epData.MediaContainer?.Metadata || [];
                                        const targetEp = episode !== undefined
                                            ? epList.find((e: any) => e.index === episode)
                                            : epList[0];
                                        if (targetEp) {
                                            const epNumStr = targetEp.index !== undefined ? `E${String(targetEp.index).padStart(2, "0")}` : "";
                                            const sNumStr = season !== undefined ? `S${String(season).padStart(2, "0")}` : "";
                                            const codeStr = sNumStr && epNumStr ? `${sNumStr}${epNumStr}` : (sNumStr || epNumStr);
                                            const candItem = {
                                                ...targetEp,
                                                title: `${matchedShow.title}${codeStr ? ` - ${codeStr}` : ""}${targetEp.title ? ` - ${targetEp.title}` : ""}`,
                                                seriesTitle: matchedShow.title,
                                                seasonIndex: season,
                                                episodeIndex: targetEp.index,
                                                showRatingKey: matchedShow.ratingKey
                                            };

                                            const candDetails = await inspectPlexMediaItemFull(activeUri, srvToken, targetEp.ratingKey);
                                            let candProbe: PlaybackProbeResult | undefined;
                                            if (candDetails?.parts && candDetails.parts.length > 0) {
                                                candProbe = await probePlexPartStreaming(activeUri, srvToken, candDetails.parts[0]);
                                            }

                                            if (candProbe && candProbe.canPlay) {
                                                matchedItem = candItem;
                                                matchedDetails = candDetails;
                                                matchedPlaybackResult = candProbe;
                                                matchedServerUrl = activeUri;
                                                matchedToken = srvToken;
                                                matchedServerName = srv.name || "Plex Server";
                                                break;
                                            } else {
                                                if (candProbe?.httpStatus === 404) {
                                                    fetch(`${activeUri}/library/metadata/${matchedShow.ratingKey}/refresh`, {
                                                        method: "PUT",
                                                        headers: { "X-Plex-Token": srvToken },
                                                        signal: AbortSignal.timeout(3000)
                                                    }).catch(() => {});
                                                }
                                                if (!fallbackCandidate) {
                                                    fallbackCandidate = candItem;
                                                    fallbackDetails = candDetails;
                                                    fallbackPlaybackResult = candProbe;
                                                    fallbackServerUrl = activeUri;
                                                    fallbackToken = srvToken;
                                                    fallbackServerName = srv.name || "Plex Server";
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                        } catch (e) {}
                        if (matchedItem) break;
                    }

                    // Also check if any result is directly an episode matching season and episode
                    if (!matchedItem) {
                        const directEps = results.filter(r => 
                            r.type === "episode" && 
                            (season === undefined || r.parentIndex === season) && 
                            (episode === undefined || r.index === episode) &&
                            isMediaTitleMatch(r.grandparentTitle || r.title, qTitle)
                        );
                        for (const matchedEp of directEps) {
                            const epNumStr = matchedEp.index !== undefined ? `E${String(matchedEp.index).padStart(2, "0")}` : (episode !== undefined ? `E${String(episode).padStart(2, "0")}` : "");
                            const sNumStr = matchedEp.parentIndex !== undefined ? `S${String(matchedEp.parentIndex).padStart(2, "0")}` : (season !== undefined ? `S${String(season).padStart(2, "0")}` : "");
                            const codeStr = sNumStr && epNumStr ? `${sNumStr}${epNumStr}` : (sNumStr || epNumStr);
                            const showName = matchedEp.grandparentTitle || qTitle;
                            const candItem = {
                                ...matchedEp,
                                title: `${showName}${codeStr ? ` - ${codeStr}` : ""}${matchedEp.title ? ` - ${matchedEp.title}` : ""}`,
                                seriesTitle: matchedEp.grandparentTitle,
                                seasonIndex: matchedEp.parentIndex ?? season,
                                episodeIndex: matchedEp.index ?? episode
                            };

                            const candDetails = await inspectPlexMediaItemFull(activeUri, srvToken, matchedEp.ratingKey);
                            let candProbe: PlaybackProbeResult | undefined;
                            if (candDetails?.parts && candDetails.parts.length > 0) {
                                candProbe = await probePlexPartStreaming(activeUri, srvToken, candDetails.parts[0]);
                            }

                            if (candProbe && candProbe.canPlay) {
                                matchedItem = candItem;
                                matchedDetails = candDetails;
                                matchedPlaybackResult = candProbe;
                                matchedServerUrl = activeUri;
                                matchedToken = srvToken;
                                matchedServerName = srv.name || "Plex Server";
                                break;
                            } else {
                                if (candProbe?.httpStatus === 404) {
                                    fetch(`${activeUri}/library/metadata/${matchedEp.ratingKey}/refresh`, {
                                        method: "PUT",
                                        headers: { "X-Plex-Token": srvToken },
                                        signal: AbortSignal.timeout(3000)
                                    }).catch(() => {});
                                }
                                if (!fallbackCandidate) {
                                    fallbackCandidate = candItem;
                                    fallbackDetails = candDetails;
                                    fallbackPlaybackResult = candProbe;
                                    fallbackServerUrl = activeUri;
                                    fallbackToken = srvToken;
                                    fallbackServerName = srv.name || "Plex Server";
                                }
                            }
                        }
                    }
                } else {
                    // Standard movie or general media match
                    const movieMatches = results.filter(r => isMediaTitleMatch(r.title, qTitle));
                    movieMatches.sort((a, b) => {
                        const aYearMatch = Boolean(year && a.year === year);
                        const bYearMatch = Boolean(year && b.year === year);
                        if (aYearMatch && !bYearMatch) return -1;
                        if (!aYearMatch && bYearMatch) return 1;
                        const cleanQNorm = qTitle.toLowerCase().replace(/[^a-z0-9]/g, "");
                        const aExact = (a.title || "").toLowerCase().replace(/[^a-z0-9]/g, "") === cleanQNorm;
                        const bExact = (b.title || "").toLowerCase().replace(/[^a-z0-9]/g, "") === cleanQNorm;
                        if (aExact && !bExact) return -1;
                        if (!aExact && bExact) return 1;
                        return 0;
                    });
                    for (const candMovie of movieMatches) {
                        const candDetails = await inspectPlexMediaItemFull(activeUri, srvToken, candMovie.ratingKey);
                        let candProbe: PlaybackProbeResult | undefined;
                        if (candDetails?.parts && candDetails.parts.length > 0) {
                            candProbe = await probePlexPartStreaming(activeUri, srvToken, candDetails.parts[0]);
                        }

                        if (candProbe && candProbe.canPlay) {
                            matchedItem = candMovie;
                            matchedDetails = candDetails;
                            matchedPlaybackResult = candProbe;
                            matchedServerUrl = activeUri;
                            matchedToken = srvToken;
                            matchedServerName = srv.name || "Plex Server";
                            break;
                        } else {
                            if (candProbe?.httpStatus === 404) {
                                fetch(`${activeUri}/library/metadata/${candMovie.ratingKey}/refresh`, {
                                    method: "PUT",
                                    headers: { "X-Plex-Token": srvToken },
                                    signal: AbortSignal.timeout(3000)
                                }).catch(() => {});
                            }
                            if (!fallbackCandidate) {
                                fallbackCandidate = candMovie;
                                fallbackDetails = candDetails;
                                fallbackPlaybackResult = candProbe;
                                fallbackServerUrl = activeUri;
                                fallbackToken = srvToken;
                                fallbackServerName = srv.name || "Plex Server";
                            }
                        }
                    }
                }
            }
            if (matchedItem) break;
        }
        if (matchedItem) break;
    }

    // If no playable candidate found across all servers/sections, use fallback candidate
    if (!matchedItem && fallbackCandidate) {
        matchedItem = fallbackCandidate;
        matchedDetails = fallbackDetails;
        matchedPlaybackResult = fallbackPlaybackResult;
        matchedServerUrl = fallbackServerUrl;
        matchedToken = fallbackToken;
        matchedServerName = fallbackServerName;
    }

    if (!matchedItem || !matchedItem.ratingKey) {
        logAgentEvent("WARN", `Media item "${searchTitle}" was not found in Plex library.`);
        let sonarrContext = "";
        try {
            const { getEnabledArrInstancesInternal, arrApiGet } = await import("@/lib/arr-client");
            const sonarrApps = await getEnabledArrInstancesInternal("sonarr");
            if (sonarrApps.success && Array.isArray(sonarrApps.data)) {
                const cleanQ = searchTitle.toLowerCase().replace(/[^a-z0-9]/g, "");
                for (const app of sonarrApps.data) {
                    const sRes = await arrApiGet(app, "/api/v3/series");
                    if (sRes.success && Array.isArray(sRes.data)) {
                        const foundSeries = sRes.data.find((s: any) => {
                            const sClean = (s.cleanTitle || s.title || "").toLowerCase().replace(/[^a-z0-9]/g, "");
                            return sClean === cleanQ || sClean.includes(cleanQ) || cleanQ.includes(sClean);
                        });
                        if (foundSeries) {
                            sonarrContext = ` (Tracked in Sonarr as "${foundSeries.title}" [${foundSeries.status}])`;
                            break;
                        }
                    }
                }
            }
        } catch (e) {}

        return {
            mediaType: season !== undefined || episode !== undefined ? "episode" : "unknown",
            title: searchTitle,
            year: year ? String(year) : undefined,
            files: [],
            audioTracks: [],
            subtitleTracks: [],
            hasEnglishAudio: false,
            hasSpanishAudio: false,
            hasEnglishSubtitles: false,
            verdict: "NOT_IN_LIBRARY",
            diagnosisSummary: `Media item "${searchTitle}"${season !== undefined ? ` (Season ${season}${episode !== undefined ? `, Episode ${episode}` : ""})` : ""}${sonarrContext} could not be located in your Plex media library on ${matchedServerName}.`
        };
    }

    // Fetch full stream details
    const details = matchedDetails || await inspectPlexMediaItemFull(matchedServerUrl, matchedToken, matchedItem.ratingKey);
    if (!details) {
        return {
            mediaType: matchedItem.type === "movie" ? "movie" : "episode",
            title: matchedItem.title,
            year: matchedItem.year ? String(matchedItem.year) : undefined,
            ratingKey: matchedItem.ratingKey,
            serverName: matchedServerName,
            files: [],
            audioTracks: [],
            subtitleTracks: [],
            hasEnglishAudio: false,
            hasSpanishAudio: false,
            hasEnglishSubtitles: false,
            verdict: "NOT_IN_LIBRARY",
            diagnosisSummary: `Could not fetch stream container metadata for ${matchedItem.title}.`
        };
    }

    // Parse audio streams
    const audioTracks: AudioTrackInfo[] = (details.rawStreams?.audio || []).map((a: any, idx: number) => ({
        id: a.id || idx + 1,
        codec: String(a.codec || "unknown").toUpperCase(),
        channels: Number(a.channels || 2),
        channelLayout: a.channelLayout || a.audioChannelLayout,
        audioChannelLayout: a.audioChannelLayout,
        bitrate: a.bitrate,
        language: a.language || "Unknown",
        languageCode: a.languageCode?.toLowerCase() || "",
        title: a.title,
        displayTitle: a.title || `${a.language || "Unknown"} (${a.codec?.toUpperCase()} ${a.channels}ch)`,
        selected: Boolean(a.selected),
        default: Boolean(a.default)
    }));

    // Parse subtitle streams
    const subtitleTracks: SubtitleTrackInfo[] = (details.rawStreams?.subtitles || []).map((s: any, idx: number) => ({
        id: s.id || idx + 1,
        codec: String(s.codec || "srt").toUpperCase(),
        language: s.language || "Unknown",
        languageCode: s.languageCode?.toLowerCase() || "",
        title: s.title || `${s.language || "Unknown"} [${s.codec?.toUpperCase()}]`,
        displayTitle: s.title || `${s.language || "Unknown"} [${s.codec?.toUpperCase()}]`,
        forced: Boolean(s.forced),
        selected: Boolean(s.selected),
        default: Boolean(s.default)
    }));

    const files: MediaFilePart[] = (details.parts || []).map((p: any) => ({
        id: p.id,
        file: p.file,
        sizeGb: p.sizeGb,
        container: p.container
    }));

    // Check language flags
    const hasEnglishAudio = audioTracks.some(a => 
        a.languageCode === "eng" || 
        a.languageCode === "en" || 
        a.language.toLowerCase() === "english" ||
        (a.title && /\b(eng|english)\b/i.test(a.title))
    );

    const hasSpanishAudio = audioTracks.some(a => 
        a.languageCode === "spa" || 
        a.languageCode === "es" || 
        a.language.toLowerCase() === "spanish" ||
        (a.title && /\b(spa|spanish|espanol|español|castellano)\b/i.test(a.title))
    );

    const hasEnglishSubtitles = subtitleTracks.some(s => 
        s.languageCode === "eng" || 
        s.languageCode === "en" || 
        s.language.toLowerCase() === "english"
    );

    const activeAudioTrack = audioTracks.find(a => a.selected) || audioTracks.find(a => a.default) || audioTracks[0];

    // Active Playback Verification: Test physical disk streaming on candidate part file
    let playbackTestResult: PlaybackProbeResult | undefined = matchedPlaybackResult;
    if (!playbackTestResult && details.parts && details.parts.length > 0) {
        playbackTestResult = await probePlexPartStreaming(matchedServerUrl, matchedToken, details.parts[0]);
    }

    // Determine verdict
    let verdict: MediaStreamInspection["verdict"] = "OK";
    let diagnosisSummary = "";
    let recommendedClientSteps: string[] | undefined;

    if (playbackTestResult && !playbackTestResult.canPlay) {
        // Storage failure or missing disk file!
        verdict = "FILE_CORRUPT";
        diagnosisSummary = `Storage playback check failed for "${matchedItem.title}": The underlying media file could not be read from disk on ${matchedServerName} (${playbackTestResult.error}). The hard drive, network share, or file path may be disconnected.`;
    } else if (hasSpanishAudio && hasEnglishAudio) {
        // CASE A: User reports Spanish, but English track DOES exist in the file!
        verdict = "AUDIO_EXISTS_CLIENT_FIX";
        const engTrack = audioTracks.find(a => 
            a.languageCode === "eng" || 
            a.languageCode === "en" || 
            a.language.toLowerCase() === "english"
        );
        const engDesc = engTrack ? `${engTrack.displayTitle || engTrack.language}` : "English";
        const currentDesc = activeAudioTrack ? `${activeAudioTrack.displayTitle || activeAudioTrack.language}` : "Spanish";

        diagnosisSummary = `Good news! The media file for "${matchedItem.title}" already contains a full English audio track (${engDesc}). However, your player is currently defaulting to the Spanish track (${currentDesc}). No redownload is required.`;

        recommendedClientSteps = [
            `1. Start playing "${matchedItem.title}" on your Plex device`,
            "2. Bring up the playback controls (press Up, Down, or OK/Select on your remote)",
            "3. Select the Audio / Subtitles icon (💬 or ⚙️ Settings)",
            `4. In the Audio Stream menu, change from "${currentDesc}" to "${engDesc}"`,
            "5. Resume playback to enjoy crystal-clear English audio!"
        ];
    } else if (hasSpanishAudio && !hasEnglishAudio) {
        // CASE B: English audio is truly missing from the file!
        verdict = "MISSING_LANGUAGE_TRACK";
        diagnosisSummary = `File container inspection confirmed: "${matchedItem.title}" ONLY contains Spanish audio (${audioTracks.map(t => t.displayTitle).join(", ")}). There is NO English audio track in this file.`;
    } else if (!hasEnglishAudio && audioTracks.length > 0) {
        verdict = "MISSING_LANGUAGE_TRACK";
        diagnosisSummary = `The media file on disk does not have an English audio track. Available audio tracks: ${audioTracks.map(t => t.displayTitle).join(", ")}.`;
    } else {
        verdict = "OK";
        diagnosisSummary = `Playback verified: "${matchedItem.title}" (${matchedItem.year || "N/A"}) is physically readable from disk on ${matchedServerName} (${playbackTestResult ? `${(playbackTestResult.bytesRead / 1024).toFixed(0)} KB in ${playbackTestResult.latencyMs}ms` : "OK"}). English audio is present and ready for Direct Play.`;
    }

    if (serverPref && !matchedServerName.toLowerCase().includes(serverPref.toLowerCase())) {
        diagnosisSummary = `Note: "${matchedItem.title}" was not located in your ${serverPref} server library, but was found and verified on ${matchedServerName}. ${diagnosisSummary}`;
    }

    logAgentEvent("INFO", `Media stream inspection completed for "${matchedItem.title}": Verdict=${verdict}`, {
        hasEnglishAudio,
        hasSpanishAudio,
        audioTracksCount: audioTracks.length,
        canPlay: playbackTestResult?.canPlay
    });

    return {
        mediaType: matchedItem.type === "movie" ? "movie" : "episode",
        title: matchedItem.title,
        showTitle: matchedItem.seriesTitle || matchedItem.grandparentTitle,
        season: matchedItem.seasonIndex ?? matchedItem.parentIndex ?? season,
        episode: matchedItem.episodeIndex ?? matchedItem.index ?? episode,
        year: matchedItem.year ? String(matchedItem.year) : undefined,
        ratingKey: matchedItem.ratingKey,
        serverName: matchedServerName,
        files,
        audioTracks,
        subtitleTracks,
        hasEnglishAudio,
        hasSpanishAudio,
        activeAudioTrack,
        hasEnglishSubtitles,
        verdict,
        diagnosisSummary,
        recommendedClientSteps,
        playbackTest: playbackTestResult
    };
}

/**
 * Evaluates candidate releases so 4K/2160p releases are NEVER silently grabbed unless the user explicitly requested or confirmed 4K.
 */
export type MediaQualityPreference = "auto" | "1080p" | "4k";

export function is4kReleaseCandidate(rel: any): boolean {
    const titleStr = String(rel?.title || "");
    const qualStr = String(rel?.quality?.quality?.name || "");
    return /\b(2160p?|4k|uhd|ultra[\s._-]*hd)\b/i.test(titleStr) || /\b(2160p?|4k|uhd)\b/i.test(qualStr);
}

export function detectQualityPreference(
    userQuestion?: string,
    explicitPreference?: string,
    explicitConfirm4k?: boolean
): { preference: MediaQualityPreference; confirm4k: boolean } {
    const q = (userQuestion || "").toLowerCase();
    const mentionsNo4kOr1080p = /\b(no\s+4k|not\s+4k|without\s+4k|skip\s+4k|avoid\s+4k|1080p|1080|720p|hd\s+only|standard\s+hd|regular\s+version|non[\s-]?4k)\b/i.test(q);
    const mentions4kInPrompt = /\b(4k|2160p|2160|uhd|ultra[\s-]*hd)\b/i.test(q);

    if (mentionsNo4kOr1080p || explicitPreference === "1080p") {
        return { preference: "1080p", confirm4k: false };
    }
    if (mentions4kInPrompt) {
        return { preference: "4k", confirm4k: true };
    }
    // Only honor LLM args for 4K when userQuestion isn't known (direct helper call); never allow LLM to bypass missing prompt confirmation
    if (!userQuestion && (explicitPreference === "4k" || explicitConfirm4k === true)) {
        return { preference: "4k", confirm4k: true };
    }
    return { preference: "auto", confirm4k: false };
}

function formatReleaseGb(sizeBytes?: number): string | undefined {
    if (!sizeBytes || isNaN(sizeBytes) || sizeBytes <= 0) return undefined;
    return `${(sizeBytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}

export function selectReleaseWith4kGate<T extends { release: any; score: number }>(
    sortedCandidates: T[],
    title: string,
    opts?: { qualityPreference?: string; confirm4k?: boolean; userQuestion?: string }
): {
    selected?: T;
    requiresQualityConfirmation?: boolean;
    has4kOption?: boolean;
    has1080pOption?: boolean;
    top4k?: T;
    topHd?: T;
    message?: string;
} {
    if (!sortedCandidates || sortedCandidates.length === 0) return {};

    const { preference } = detectQualityPreference(opts?.userQuestion, opts?.qualityPreference, opts?.confirm4k);
    const uhdCandidates = sortedCandidates.filter(c => is4kReleaseCandidate(c.release));
    const hdCandidates = sortedCandidates.filter(c => !is4kReleaseCandidate(c.release));
    const top4k = uhdCandidates[0];
    const topHd = hdCandidates[0];

    if (preference === "4k") {
        return { selected: top4k || sortedCandidates[0], top4k, topHd };
    }

    if (preference === "1080p") {
        if (topHd) return { selected: topHd, top4k, topHd };
        if (top4k) {
            const sizeStr = formatReleaseGb(top4k.release?.size);
            return {
                requiresQualityConfirmation: true,
                has4kOption: true,
                has1080pOption: false,
                top4k,
                message: `No 1080p release was found for "${title}" — only a **4K (${top4k.release?.quality?.quality?.name || "2160p UHD"}${sizeStr ? `, ${sizeStr}` : ""})** release is available. Would you like me to download the **4K version**?`
            };
        }
        return {};
    }

    // preference === "auto": ask before grabbing if any 4K option exists (or would be picked)
    if (top4k) {
        const size4k = formatReleaseGb(top4k.release?.size);
        const sizeHd = formatReleaseGb(topHd?.release?.size);
        const message = topHd
            ? `A **4K (2160p)** release${size4k ? ` (${size4k})` : ""} is available for **"${title}"**, along with a **1080p** release${sizeHd ? ` (${sizeHd})` : ""}. Would you like the **4K version** before I start the download, or should I grab **1080p**?`
            : `The only verified release found for **"${title}"** is **4K (${top4k.release?.quality?.quality?.name || "2160p UHD"}${size4k ? `, ${size4k}` : ""})**. Would you like me to download the **4K version**?`;
        return {
            requiresQualityConfirmation: true,
            has4kOption: true,
            has1080pOption: Boolean(topHd),
            top4k,
            topHd,
            message
        };
    }

    return { selected: sortedCandidates[0], topHd };
}

export function getQualityIsolatedArrApps<T extends { id?: string; name?: string | null }>(
    apps: T[],
    preference: MediaQualityPreference,
    defaultId?: string | null,
    default4kId?: string | null
): T[] {
    if (!apps || apps.length <= 1) return apps || [];
    const isDedicated4k = (a: T) =>
        (Boolean(default4kId && default4kId !== "none" && a.id === default4kId && a.id !== defaultId)) ||
        /\b(4k|2160p?|uhd)\b/i.test(String(a.name || ""));

    const uhdApps = apps.filter(isDedicated4k);
    const hdApps = apps.filter(a => !isDedicated4k(a));

    if (preference === "4k") {
        if (uhdApps.length > 0) {
            const primary4k = default4kId ? uhdApps.find(a => a.id === default4kId) : undefined;
            return primary4k ? [primary4k, ...uhdApps.filter(a => a.id !== primary4k.id)] : uhdApps;
        }
        return apps;
    }

    // For "1080p" or "auto": strictly keep on non-4K instances when any non-4K instance exists
    if (hdApps.length > 0) {
        const primaryHd = defaultId ? hdApps.find(a => a.id === defaultId) : undefined;
        return primaryHd ? [primaryHd, ...hdApps.filter(a => a.id !== primaryHd.id)] : hdApps;
    }
    return apps;
}

function pickPreferredArrInstance(
    apps: any[],
    desiredIs4k: boolean,
    defaultId?: string | null,
    default4kId?: string | null
) {
    const isolated = getQualityIsolatedArrApps(apps, desiredIs4k ? "4k" : "1080p", defaultId, default4kId);
    return isolated[0] || apps[0];
}

async function resolveArrProfileAndFolder(
    targetApp: any,
    configuredProfileId?: number | null,
    configuredFolder?: string | null
): Promise<{ qualityProfileId: number; rootFolderPath: string } | null> {
    const [profilesRes, foldersRes] = await Promise.all([
        arrApiGet(targetApp, "/api/v3/qualityprofile"),
        arrApiGet(targetApp, "/api/v3/rootfolder")
    ]);
    const availableProfiles = profilesRes.success && Array.isArray(profilesRes.data) ? profilesRes.data : [];
    const availableFolders = foldersRes.success && Array.isArray(foldersRes.data) ? foldersRes.data : [];
    if (availableProfiles.length === 0 || availableFolders.length === 0) return null;

    const qualityProfileId =
        configuredProfileId && availableProfiles.some((p: any) => p.id === configuredProfileId)
            ? configuredProfileId
            : availableProfiles[0].id;
    const rootFolderPath =
        configuredFolder && availableFolders.some((f: any) => f.path === configuredFolder)
            ? configuredFolder
            : availableFolders[0].path;
    return { qualityProfileId, rootFolderPath };
}

/**
 * Searches indexers via Radarr, validates releases for English audio and quality profile, and grabs replacement.
 * Automatically escalates to an Admin Support Ticket if no valid release is found.
 */
export async function searchAndGrabRadarrReplacement(
    title: string,
    year?: number,
    reason: string = "Spanish only / Missing English audio track",
    user?: any,
    mediaInspection?: any,
    qualityOpts?: { qualityPreference?: string; confirm4k?: boolean; userQuestion?: string }
): Promise<{
    success: boolean;
    requiresQualityConfirmation?: boolean;
    has4kOption?: boolean;
    has1080pOption?: boolean;
    alreadyOptimal?: boolean;
    deletedCam?: boolean;
    isPreRelease?: boolean;
    digitalReleaseDate?: string;
    existingFile?: string;
    existingScore?: number;
    releaseTitle?: string;
    indexer?: string;
    quality?: string;
    sizeFormatted?: string;
    alternativeTitle?: string;
    alternativeQuality?: string;
    alternativeSizeFormatted?: string;
    escalated?: boolean;
    ticketId?: string;
    message?: string;
    error?: string;
}> {
    const userIdentifier = user?.username || user?.email || "anonymous";

    const settings = await prisma.settings.findFirst({ where: { id: "global" } }).catch(() => null);
    const maxGrabs = settings?.aiMaxDailyGrabs ?? 3;

    // 1. Guardrail Rate Limit Check
    const rateLimit = checkAgentRateLimit(userIdentifier, maxGrabs);
    if (!rateLimit.allowed) {
        logAgentEvent("WARN", `Rate limit prevented Radarr replacement for "${title}" by "${userIdentifier}": ${rateLimit.reason}`);
        return {
            success: false,
            error: rateLimit.reason
        };
    }

    logAgentEvent("INFO", `Initiating autonomous Radarr search & replace for "${title}"`, { reason, userIdentifier });

    // 2. Fetch enabled Radarr instances
    const appsRes = await getEnabledArrInstancesInternal("radarr");
    if (!appsRes.success || !appsRes.data || appsRes.data.length === 0) {
        logAgentEvent("ERROR", "No enabled Radarr instances found in system settings");
        const escalation = await escalateToAdminTicket({
            user,
            title,
            issue: `User requested replacement for "${title}" due to "${reason}", but no enabled Radarr instances were found.`,
            stepsTaken: [
                `1. Inspected media streams: Missing English audio confirmed.`,
                `2. Attempted autonomous Radarr search: No enabled Radarr instances configured.`
            ],
            recommendation: "Configure and enable a Radarr instance in Settings -> Monitoring & Apps."
        });
        return {
            success: false,
            escalated: true,
            ticketId: escalation.ticketId,
            error: "No Radarr instance is connected. A support ticket has been sent to the server administrator."
        };
    }

    // 3. Locate movie across quality-appropriate Radarr instances (never mix 4K onto 1080p Radarr when dedicated instances exist)
    const qualityIntent = detectQualityPreference(qualityOpts?.userQuestion, qualityOpts?.qualityPreference, qualityOpts?.confirm4k);
    const orderedApps = getQualityIsolatedArrApps(
        appsRes.data,
        qualityIntent.preference,
        settings?.seerrDefaultMovieAppId,
        settings?.seerrDefaultMovie4kAppId
    );

    let matchedApp: any = null;
    let targetMovie: any = null;
    let targetMovieId = 0;

    // Priority 1: Check existing Radarr library across prioritized instances
    for (const curApp of orderedApps) {
        try {
            const libRes = await arrApiGet(curApp, "/api/v3/movie");
            if (libRes.success && Array.isArray(libRes.data)) {
                const titleMatches = libRes.data.filter((m: any) => isMediaTitleMatch(m.title, title));
                const libMovie = (year ? titleMatches.find((m: any) => m.year === year) : null) || titleMatches[0];
                if (libMovie) {
                    matchedApp = curApp;
                    targetMovie = libMovie;
                    if (libMovie.id) {
                        targetMovieId = libMovie.id;
                        break;
                    }
                }
            }
        } catch (e) {}
    }

    // Priority 2: If not in library, check lookup across prioritized instances
    if (!targetMovie) {
        for (const curApp of orderedApps) {
            try {
                const lookupRes = await arrApiGet(curApp, `/api/v3/movie/lookup?term=${encodeURIComponent(title)}`);
                if (lookupRes.success && Array.isArray(lookupRes.data) && lookupRes.data.length > 0) {
                    const titleMatches = lookupRes.data.filter((m: any) => isMediaTitleMatch(m.title, title));
                    const matchedMovie = (year ? titleMatches.find((m: any) => m.year === year) : null) || titleMatches[0];
                    if (matchedMovie) {
                        matchedApp = curApp;
                        targetMovie = matchedMovie;
                        if (matchedMovie.id) {
                            targetMovieId = matchedMovie.id;
                        }
                        break;
                    }
                }
            } catch (e) {}
        }
    }

    if (!targetMovie) {
        logAgentEvent("WARN", `Movie "${title}" not found in Radarr library or lookup across ${appsRes.data.length} instance(s).`);
        const escalation = await escalateToAdminTicket({
            user,
            title,
            issue: `User reported issue with "${title}" (${reason}). Movie was not found in Radarr library to trigger an automated release search.`,
            stepsTaken: [
                `1. Inspected Plex media: English audio track missing.`,
                `2. Looked up movie in Radarr: Movie "${title}" is not registered in any enabled Radarr instance.`
            ],
            recommendation: `Add "${title}" to Radarr and search indexers for an English 1080p release.`
        });
        return {
            success: false,
            escalated: true,
            ticketId: escalation.ticketId,
            error: `Movie "${title}" could not be located in Radarr. A ticket was created for your server administrator.`
        };
    }

    let app = matchedApp || appsRes.data[0];

    // 3.5 Check Pre-Release / Unreleased Digital Status:
    // If digitalRelease date is in the future, or status is inCinemas with no past digital/physical release,
    // any current download on the server is an unreleased CAM / bootleg rip with hardcoded subtitles.
    // Clean digital releases do NOT exist yet; delete the CAM file from disk/Radarr and leave monitored.
    const now = new Date();
    const digitalReleaseStr = targetMovie.digitalRelease;
    const digitalDate = digitalReleaseStr ? new Date(digitalReleaseStr) : null;
    const physicalDate = targetMovie.physicalRelease ? new Date(targetMovie.physicalRelease) : null;
    const isDigitalOut = Boolean(digitalDate && digitalDate <= now);
    const isPhysicalOut = Boolean(physicalDate && physicalDate <= now);
    const isReleased = isDigitalOut || isPhysicalOut;
    const isUnreleasedDigital = Boolean((digitalDate && digitalDate > now) || (!isReleased && targetMovie.status === "inCinemas"));

    if (isUnreleasedDigital) {
        const formattedDate = digitalDate
            ? digitalDate.toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric", timeZone: "UTC" })
            : "in theaters / upcoming";

        logAgentEvent("INFO", `Detected pre-release CAM/leak for unreleased movie "${targetMovie.title || title}". Digital release is ${formattedDate}. Deleting file and keeping monitored.`);

        let deletedFilesCount = 0;

        // A. Delete movie file from Radarr instance
        if (targetMovieId > 0) {
            try {
                const filesRes = await arrApiGet(app, `/api/v3/moviefile?movieId=${targetMovieId}`);
                if (filesRes.success && Array.isArray(filesRes.data) && filesRes.data.length > 0) {
                    for (const f of filesRes.data) {
                        if (f.id) {
                            const delRes = await arrApiDelete(app, `/api/v3/moviefile/${f.id}`);
                            if (delRes.success) deletedFilesCount++;
                        }
                    }
                } else if (targetMovie.movieFileId && targetMovie.movieFileId > 0) {
                    const delRes = await arrApiDelete(app, `/api/v3/moviefile/${targetMovie.movieFileId}`);
                    if (delRes.success) deletedFilesCount++;
                }

                // Ensure movie remains monitored in Radarr so official clean copy is grabbed upon release
                targetMovie.monitored = true;
                await arrApiPut(app, `/api/v3/movie/${targetMovieId}`, targetMovie).catch(() => {});
            } catch (err: any) {
                logAgentEvent("WARN", `Error deleting Radarr movie file for ${targetMovieId}: ${err?.message}`);
            }
        }

        // B. Delete from Plex if ratingKey is available
        if (mediaInspection?.ratingKey) {
            try {
                let plexToken = "";
                if (settings?.mainPlexToken) {
                    try { plexToken = decryptData(settings.mainPlexToken); } catch {}
                }
                const servers = plexToken ? await getPlexServers(plexToken).catch(() => []) : [];
                const targetServer = (mediaInspection.serverName ? servers.find(s => s.name === mediaInspection.serverName) : null) || servers[0];
                const token = targetServer?.accessToken || plexToken;
                const conn = targetServer?.connections?.[0]?.uri || (targetServer as any)?.uri || settings?.mainPlexUrl || "";
                if (conn && token) {
                    await deleteMediaFromPlexServer(conn, token, mediaInspection.ratingKey, targetServer?.name);
                }
            } catch (plexErr: any) {
                logAgentEvent("WARN", `Could not delete from Plex: ${plexErr?.message}`);
            }
        }

        return {
            success: true,
            deletedCam: true,
            isPreRelease: true,
            digitalReleaseDate: formattedDate,
            releaseTitle: `CAM / Pre-Release Rip (Official Digital Release: ${formattedDate})`,
            message: `The official digital release for "${targetMovie.title || title}" is not out until ${formattedDate}. The version currently downloaded was a pre-release CAM/leak with hardcoded subtitles and has been deleted. The title remains monitored in Radarr and will automatically download a clean, official copy upon release.`
        };
    }

    if (targetMovieId === 0) {
        // Choose default 1080p vs 4K Radarr instance for missing movies
        app = pickPreferredArrInstance(
            appsRes.data,
            qualityIntent.preference === "4k",
            settings?.seerrDefaultMovieAppId,
            settings?.seerrDefaultMovie4kAppId
        );

        // If movie isn't in Radarr yet and caller hasn't confirmed 4K vs 1080p, check indexers by TMDb ID first before adding
        if (qualityIntent.preference === "auto" && targetMovie.tmdbId) {
            const probeRelRes = await arrApiGet(app, `/api/v3/release?tmdbId=${targetMovie.tmdbId}`).catch(() => ({ success: false, data: [] }));
            if (probeRelRes.success && Array.isArray(probeRelRes.data) && probeRelRes.data.length > 0) {
                const probeEvaluated: Array<{ release: any; score: number }> = [];
                for (const rel of probeRelRes.data) {
                    const validation = validateMediaReleaseCandidate(rel, "movie", "English");
                    if (validation.ok) probeEvaluated.push({ release: rel, score: validation.score });
                }
                probeEvaluated.sort((a, b) => b.score - a.score);
                const probeGate = selectReleaseWith4kGate(probeEvaluated, targetMovie.title || title, qualityOpts);
                if (probeGate.requiresQualityConfirmation) {
                    logAgentEvent("INFO", `Paused Radarr add/download for "${title}" to ask user about 4K vs 1080p preference.`);
                    return {
                        success: true,
                        requiresQualityConfirmation: true,
                        has4kOption: probeGate.has4kOption,
                        has1080pOption: probeGate.has1080pOption,
                        releaseTitle: probeGate.top4k?.release?.title,
                        quality: probeGate.top4k?.release?.quality?.quality?.name || "2160p UHD",
                        sizeFormatted: formatReleaseGb(probeGate.top4k?.release?.size),
                        alternativeTitle: probeGate.topHd?.release?.title,
                        alternativeQuality: probeGate.topHd?.release?.quality?.quality?.name || (probeGate.topHd ? "1080p" : undefined),
                        alternativeSizeFormatted: formatReleaseGb(probeGate.topHd?.release?.size),
                        message: probeGate.message
                    };
                }
            }
        }

        // Add the missing movie directly into Radarr so releases attach and import cleanly
        const desiredIs4k = qualityIntent.preference === "4k";
        const profFolder = await resolveArrProfileAndFolder(
            app,
            desiredIs4k ? settings?.seerrDefaultMovie4kProfileId : settings?.seerrDefaultMovieProfileId,
            desiredIs4k ? settings?.seerrDefaultMovie4kRootFolder : settings?.seerrDefaultMovieRootFolder
        );
        if (profFolder) {
            const { id: _unusedId, ...cleanedLookup } = targetMovie;
            const addRes = await arrApiPost(app, "/api/v3/movie", {
                ...cleanedLookup,
                qualityProfileId: profFolder.qualityProfileId,
                rootFolderPath: profFolder.rootFolderPath,
                monitored: true,
                addOptions: { searchForMovie: false }
            });
            if (addRes.success && addRes.data?.id) {
                targetMovie = addRes.data;
                targetMovieId = addRes.data.id;
                logAgentEvent("INFO", `Added missing movie "${targetMovie.title || title}" to Radarr (${app.name}) with movieId=${targetMovieId}`);
            } else if (targetMovie.tmdbId) {
                // Re-check library in case it was concurrently added
                const libCheck = await arrApiGet(app, "/api/v3/movie");
                const existing = libCheck.success && Array.isArray(libCheck.data)
                    ? libCheck.data.find((m: any) => m.tmdbId === targetMovie.tmdbId)
                    : null;
                if (existing?.id) {
                    targetMovie = existing;
                    targetMovieId = existing.id;
                }
            }
        }

        if (targetMovieId === 0) {
            logAgentEvent("WARN", `Movie "${title}" found in lookup but could not be added to Radarr library.`);
            const escalation = await escalateToAdminTicket({
                user,
                title,
                issue: `User requested "${title}" (${reason}). Movie was looked up in Radarr (${app.name}) but could not be added automatically.`,
                stepsTaken: [
                    `1. Searched Radarr lookup for "${title}".`,
                    `2. Attempted to add movie to "${app.name}" before grabbing release: no quality profile/root folder or API error.`
                ],
                recommendation: `Add "${title}" manually in Radarr and search indexers.`
            });
            return {
                success: false,
                escalated: true,
                ticketId: escalation.ticketId,
                error: `Movie "${title}" could not be added to Radarr library. A ticket was created for your server administrator.`
            };
        }
    } else if (targetMovie && targetMovie.monitored === false) {
        targetMovie.monitored = true;
        await arrApiPut(app, `/api/v3/movie/${targetMovieId}`, targetMovie).catch(() => {});
    }

    // 4. Fetch candidate releases from indexers via Radarr
    logAgentEvent("INFO", `Querying indexers for Radarr movieId=${targetMovieId} ("${title}") on "${app.name}"`);
    const releaseRes = await arrApiGet(app, `/api/v3/release?movieId=${targetMovieId}`);
    if (!releaseRes.success || !Array.isArray(releaseRes.data) || releaseRes.data.length === 0) {
        const escalation = await escalateToAdminTicket({
            user,
            title,
            issue: `Missing English audio for "${title}". Searched Radarr indexers, but zero releases were returned.`,
            stepsTaken: [
                `1. Verified missing English track in media container.`,
                `2. Queried Radarr indexers for movie ID ${targetMovieId}: 0 indexer releases returned.`
            ],
            recommendation: `Verify Prowlarr/Torznab indexers connectivity, or search manually for an English copy of "${title}".`
        });
        return {
            success: false,
            escalated: true,
            ticketId: escalation.ticketId,
            error: `No releases were returned by your server's indexers for "${title}". A high-priority ticket was dispatched to your administrator.`
        };
    }

    // 5. Evaluate and score releases against strict guardrails
    const evaluatedReleases: Array<{ release: any; score: number }> = [];

    for (const rel of releaseRes.data) {
        const validation = validateMediaReleaseCandidate(rel, "movie", "English");
        if (validation.ok) {
            evaluatedReleases.push({ release: rel, score: validation.score });
        }
    }

    if (evaluatedReleases.length === 0) {
        // Check if existing movie file on disk already has an equal or higher Custom Format score
        const hasEqualOrHigherScoreRejection = releaseRes.data.some((r: any) =>
            Array.isArray(r.rejections) && r.rejections.some((rej: string) =>
                rej.includes("equal or higher Custom Format score") || rej.includes("Existing file on disk has a equal")
            )
        );

        if (hasEqualOrHigherScoreRejection) {
            logAgentEvent("INFO", `Radarr existing file is already optimal for movie "${title}"`);
            return {
                success: true,
                alreadyOptimal: true,
                releaseTitle: title,
                quality: "1080p / 4K",
                existingFile: title,
                existingScore: 900000
            };
        }

        logAgentEvent("WARN", `All ${releaseRes.data.length} candidate releases for "${title}" were rejected by safety guardrails.`);
        const escalation = await escalateToAdminTicket({
            user,
            title,
            issue: `Missing English audio for "${title}". Searched indexers (found ${releaseRes.data.length} releases), but ALL were rejected by guardrails (foreign-only, low-quality CAM, or zero seeders).`,
            stepsTaken: [
                `1. Inspected file: Confirmed Spanish only audio.`,
                `2. Found ${releaseRes.data.length} releases on indexers.`,
                `3. Filtered candidates: None met English language, 1080p, and seeders criteria.`
            ],
            recommendation: `Check indexers for an English Bluray/WEBDL release of "${title}" and manually grab.`
        });
        return {
            success: false,
            escalated: true,
            ticketId: escalation.ticketId,
            error: `Found ${releaseRes.data.length} releases on indexers, but none contained verified English audio with sufficient quality and seeders. An admin escalation ticket has been dispatched.`
        };
    }

    // Sort by highest score and apply 4K confirmation gate
    evaluatedReleases.sort((a, b) => b.score - a.score);
    const gate = selectReleaseWith4kGate(evaluatedReleases, targetMovie.title || title, qualityOpts);
    if (gate.requiresQualityConfirmation) {
        logAgentEvent("INFO", `Paused Radarr download for "${title}" to ask user about 4K vs 1080p preference.`);
        return {
            success: true,
            requiresQualityConfirmation: true,
            has4kOption: gate.has4kOption,
            has1080pOption: gate.has1080pOption,
            releaseTitle: gate.top4k?.release?.title,
            quality: gate.top4k?.release?.quality?.quality?.name || "2160p UHD",
            sizeFormatted: formatReleaseGb(gate.top4k?.release?.size),
            alternativeTitle: gate.topHd?.release?.title,
            alternativeQuality: gate.topHd?.release?.quality?.quality?.name || (gate.topHd ? "1080p" : undefined),
            alternativeSizeFormatted: formatReleaseGb(gate.topHd?.release?.size),
            message: gate.message
        };
    }

    const bestCandidate = gate.selected?.release || evaluatedReleases[0].release;

    // Also ensure we never send a 4K release to a non-4K Radarr instance
    const isTargetApp4k =
        (Boolean(settings?.seerrDefaultMovie4kAppId && app.id === settings.seerrDefaultMovie4kAppId && app.id !== settings?.seerrDefaultMovieAppId)) ||
        /\b(4k|2160p?|uhd)\b/i.test(String(app?.name || ""));
    if (!isTargetApp4k && is4kReleaseCandidate(bestCandidate)) {
        return {
            success: false,
            error: `Blocked 4K release "${bestCandidate.title}" from being sent to non-4K Radarr instance "${app.name}". Specify 1080p or use a 4K Radarr instance.`
        };
    }

    // 6. Dispatch release download to Radarr
    logAgentEvent("INFO", `Grabbing top candidate release for "${title}": "${bestCandidate.title}" (score=${evaluatedReleases[0].score})`);

    const grabRes = await arrApiPost(app, "/api/v3/release", {
        guid: bestCandidate.guid,
        indexerId: bestCandidate.indexerId,
        movieId: targetMovieId
    });

    if (!grabRes.success) {
        logAgentEvent("ERROR", `Radarr release grab rejected: ${grabRes.error}`);
        const escalation = await escalateToAdminTicket({
            user,
            title,
            issue: `Attempted to download verified English release "${bestCandidate.title}" for "${title}", but Radarr API rejected the command: ${grabRes.error}`,
            stepsTaken: [
                `1. Inspected file: Confirmed missing English audio.`,
                `2. Found matching candidate: "${bestCandidate.title}".`,
                `3. POST /api/v3/release failed: ${grabRes.error}`
            ],
            recommendation: `Check Radarr download client configuration or disk space.`
        });
        return {
            success: false,
            escalated: true,
            ticketId: escalation.ticketId,
            error: `Download dispatch failed in Radarr: ${grabRes.error}. An admin ticket has been opened.`
        };
    }

    // 7. Record grab action for rate limiting and audit
    recordAgentGrabAction(userIdentifier, "RADARR_REPLACE", title, maxGrabs);

    const sizeGb = bestCandidate.size ? (bestCandidate.size / (1024 * 1024 * 1024)).toFixed(2) + " GB" : "Unknown size";
    const qualityName = bestCandidate.quality?.quality?.name || "1080p";

    return {
        success: true,
        releaseTitle: bestCandidate.title,
        indexer: bestCandidate.indexer,
        quality: qualityName,
        sizeFormatted: sizeGb
    };
}

/**
 * Searches Sonarr indexers for TV episodes, verifies English audio, and queues replacement.
 */
export async function searchAndGrabSonarrReplacement(
    title: string,
    seasonNumber?: number,
    episodeNumber?: number,
    reason: string = "Missing English audio track / Corrupt episode",
    user?: any,
    qualityOpts?: { qualityPreference?: string; confirm4k?: boolean; userQuestion?: string }
): Promise<{
    success: boolean;
    requiresQualityConfirmation?: boolean;
    has4kOption?: boolean;
    has1080pOption?: boolean;
    releaseTitle?: string;
    indexer?: string;
    quality?: string;
    sizeFormatted?: string;
    alternativeTitle?: string;
    alternativeQuality?: string;
    alternativeSizeFormatted?: string;
    message?: string;
    escalated?: boolean;
    ticketId?: string;
    error?: string;
    alreadyOptimal?: boolean;
    existingFile?: string;
    existingScore?: number;
}> {
    const userIdentifier = user?.username || user?.email || "anonymous";

    const settings = await prisma.settings.findFirst({ where: { id: "global" } }).catch(() => null);
    const maxGrabs = settings?.aiMaxDailyGrabs ?? 3;

    const rateLimit = checkAgentRateLimit(userIdentifier, maxGrabs);
    if (!rateLimit.allowed) {
        return { success: false, error: rateLimit.reason };
    }

    const appsRes = await getEnabledArrInstancesInternal("sonarr");
    if (!appsRes.success || !appsRes.data || appsRes.data.length === 0) {
        const escalation = await escalateToAdminTicket({
            user,
            title,
            issue: `User requested TV replacement for "${title}" (S${seasonNumber || 1}E${episodeNumber || 1}), but no Sonarr instances are connected.`,
            stepsTaken: ["1. TV episode stream inspection", "2. Looked up Sonarr instances: none enabled"],
            recommendation: "Enable Sonarr instance in system settings."
        });
        return { success: false, escalated: true, ticketId: escalation.ticketId, error: "No Sonarr instance configured." };
    }

    // Clean search title to handle "R.J. Decker S02E05", "R.J. Decker", etc.
    const cleaned = cleanMediaSearchQuery(title);
    const effectiveTitle = cleaned.title || title;
    const effectiveSeason = seasonNumber !== undefined ? seasonNumber : cleaned.season;
    const effectiveEpisode = episodeNumber !== undefined ? episodeNumber : cleaned.episode;

    let matchedApp: any = null;
    let seriesId = 0;
    const sonarrQualityIntent = detectQualityPreference(qualityOpts?.userQuestion, qualityOpts?.qualityPreference, qualityOpts?.confirm4k);
    const orderedSonarrApps = getQualityIsolatedArrApps(
        appsRes.data,
        sonarrQualityIntent.preference,
        settings?.seerrDefaultTvAppId,
        settings?.seerrDefaultTv4kAppId
    );

    // 1. Check existing series in quality-appropriate Sonarr instances
    for (const app of orderedSonarrApps) {
        try {
            const seriesRes = await arrApiGet(app, "/api/v3/series");
            if (seriesRes.success && Array.isArray(seriesRes.data)) {
                const matched = seriesRes.data.find((s: any) => isMediaTitleMatch(s.title, effectiveTitle));
                if (matched?.id) {
                    matchedApp = app;
                    seriesId = matched.id;
                    break;
                }
            }
        } catch (e) {}
    }

    // 2. Fallback: series lookup & auto-add to Sonarr if not in library yet
    let lookupSeriesObj: any = null;
    if (seriesId === 0) {
        for (const app of orderedSonarrApps) {
            try {
                const seriesRes = await arrApiGet(app, `/api/v3/series/lookup?term=${encodeURIComponent(effectiveTitle)}`);
                if (seriesRes.success && Array.isArray(seriesRes.data) && seriesRes.data.length > 0) {
                    const matched = seriesRes.data.find((s: any) => isMediaTitleMatch(s.title, effectiveTitle)) || seriesRes.data[0];
                    if (matched?.id && matched.id > 0) {
                        matchedApp = app;
                        seriesId = matched.id;
                        break;
                    }
                    if (!lookupSeriesObj && matched) {
                        lookupSeriesObj = matched;
                        matchedApp = app;
                    }
                }
            } catch (e) {}
        }

        if (seriesId === 0 && lookupSeriesObj && matchedApp) {
            const desiredIs4k = sonarrQualityIntent.preference === "4k";
            const profFolder = await resolveArrProfileAndFolder(
                matchedApp,
                desiredIs4k ? settings?.seerrDefaultTv4kProfileId : settings?.seerrDefaultTvProfileId,
                desiredIs4k ? settings?.seerrDefaultTv4kRootFolder : settings?.seerrDefaultTvRootFolder
            );
            if (profFolder) {
                const { id: _unusedId, languageProfileId: lookupLangId, ...cleanedSeries } = lookupSeriesObj;
                const addBody: any = {
                    ...cleanedSeries,
                    qualityProfileId: profFolder.qualityProfileId,
                    rootFolderPath: profFolder.rootFolderPath,
                    monitored: true,
                    addOptions: {
                        monitor: effectiveSeason !== undefined ? "future" : "all",
                        searchForMissingEpisodes: false
                    }
                };
                if (lookupLangId !== undefined) {
                    addBody.languageProfileId = lookupLangId || 1;
                }
                const addSeriesRes = await arrApiPost(matchedApp, "/api/v3/series", addBody);
                if (addSeriesRes.success && addSeriesRes.data?.id) {
                    seriesId = addSeriesRes.data.id;
                    logAgentEvent("INFO", `Added missing series "${effectiveTitle}" to Sonarr (${matchedApp.name}) with seriesId=${seriesId}`);
                }
            }
        }
    }

    if (seriesId === 0 || !matchedApp) {
        const escalation = await escalateToAdminTicket({
            user,
            title: effectiveTitle,
            issue: `Series "${effectiveTitle}" not found in Sonarr to replace S${effectiveSeason || 1}E${effectiveEpisode || 1}.`,
            stepsTaken: ["1. Checked Sonarr library across all connected instances: Series not found."],
            recommendation: `Add "${effectiveTitle}" to Sonarr and monitor.`
        });
        return { success: false, escalated: true, ticketId: escalation.ticketId, error: `Series "${effectiveTitle}" not found in Sonarr.` };
    }

    // 3. If specific season and episode requested, inspect episode, existing file, and indexer releases
    try {
        if (effectiveSeason !== undefined && effectiveEpisode !== undefined) {
            const epRes = await arrApiGet(matchedApp, `/api/v3/episode?seriesId=${seriesId}`);
            if (epRes.success && Array.isArray(epRes.data)) {
                const targetEp = epRes.data.find((e: any) => e.seasonNumber === effectiveSeason && e.episodeNumber === effectiveEpisode);
                if (targetEp?.id) {
                    // Check if existing file is already on disk and its quality / custom format score
                    let existingFile: any = null;
                    if (targetEp.hasFile && targetEp.episodeFileId) {
                        try {
                            const fileRes = await arrApiGet(matchedApp, `/api/v3/episodefile/${targetEp.episodeFileId}`);
                            if (fileRes.success && fileRes.data) {
                                existingFile = fileRes.data;
                            }
                        } catch (e) {}
                    }

                    // Query candidate releases from indexers via Sonarr
                    const releaseRes = await arrApiGet(matchedApp, `/api/v3/release?episodeId=${targetEp.id}`);
                    if (releaseRes.success && Array.isArray(releaseRes.data)) {
                        const releases = releaseRes.data;

                        // Check if Sonarr's existing file is already optimal
                        const hasEqualOrHigherScoreRejection = releases.some((r: any) =>
                            Array.isArray(r.rejections) && r.rejections.some((rej: string) =>
                                rej.includes("equal or higher Custom Format score") || rej.includes("Existing file on disk has a equal")
                            )
                        );

                        if (existingFile && (hasEqualOrHigherScoreRejection || targetEp.qualityCutoffNotMet === false)) {
                            const fileName = existingFile.relativePath || (existingFile.path ? existingFile.path.split(/[/\\]/).pop() : "Current file");
                            const existingQuality = existingFile.quality?.quality?.name || "1080p";
                            logAgentEvent("INFO", `Sonarr existing file is already optimal for ${effectiveTitle} S${effectiveSeason}E${effectiveEpisode}: "${fileName}" (score: ${existingFile.customFormatScore ?? 0})`);
                            return {
                                success: true,
                                alreadyOptimal: true,
                                releaseTitle: fileName,
                                quality: existingQuality,
                                existingFile: fileName,
                                existingScore: existingFile.customFormatScore ?? 0
                            };
                        }

                        // Filter approved/grabable candidates that pass safety checks
                        const validReleases = releases.filter((r: any) => {
                            if (r.approved === false && Array.isArray(r.rejections) && r.rejections.length > 0) {
                                return false;
                            }
                            return true;
                        });

                        if (validReleases.length > 0) {
                            const scoredSonarr = validReleases
                                .map((r: any) => ({ release: r, score: Number(r.customFormatScore || 0) }))
                                .sort((a: { release: any; score: number }, b: { release: any; score: number }) => b.score - a.score);
                            const gate = selectReleaseWith4kGate(scoredSonarr, `${effectiveTitle} S${effectiveSeason}E${effectiveEpisode}`, qualityOpts);
                            if (gate.requiresQualityConfirmation) {
                                logAgentEvent("INFO", `Paused Sonarr download for "${effectiveTitle} S${effectiveSeason}E${effectiveEpisode}" to ask user about 4K vs 1080p preference.`);
                                return {
                                    success: true,
                                    requiresQualityConfirmation: true,
                                    has4kOption: gate.has4kOption,
                                    has1080pOption: gate.has1080pOption,
                                    releaseTitle: gate.top4k?.release?.title,
                                    quality: gate.top4k?.release?.quality?.quality?.name || "2160p UHD",
                                    sizeFormatted: formatReleaseGb(gate.top4k?.release?.size),
                                    alternativeTitle: gate.topHd?.release?.title,
                                    alternativeQuality: gate.topHd?.release?.quality?.quality?.name || (gate.topHd ? "1080p" : undefined),
                                    alternativeSizeFormatted: formatReleaseGb(gate.topHd?.release?.size),
                                    message: gate.message
                                };
                            }
                            const topRelease = gate.selected?.release || scoredSonarr[0].release;
                            const grabRes = await arrApiPost(matchedApp, "/api/v3/release", {
                                guid: topRelease.guid,
                                indexerId: topRelease.indexerId,
                                seriesId,
                                episodeIds: [targetEp.id]
                            });

                            if (grabRes.success) {
                                recordAgentGrabAction(userIdentifier, "SONARR_REPLACE", `${effectiveTitle} S${effectiveSeason}E${effectiveEpisode}`, maxGrabs);
                                const sizeGb = topRelease.size ? (topRelease.size / (1024 * 1024 * 1024)).toFixed(2) + " GB" : undefined;
                                return {
                                    success: true,
                                    releaseTitle: topRelease.title,
                                    indexer: topRelease.indexer,
                                    quality: topRelease.quality?.quality?.name || "HDTV / WEB-DL",
                                    sizeFormatted: sizeGb
                                };
                            }
                        }

                        // If no releases were found or all rejected, and there's an existing file
                        if (existingFile) {
                            const fileName = existingFile.relativePath || (existingFile.path ? existingFile.path.split(/[/\\]/).pop() : "Current file");
                            return {
                                success: true,
                                alreadyOptimal: true,
                                releaseTitle: fileName,
                                quality: existingFile.quality?.quality?.name || "1080p",
                                existingFile: fileName,
                                existingScore: existingFile.customFormatScore ?? 0
                            };
                        }

                        // No file and no valid releases -> escalate to admin
                        const escalation = await escalateToAdminTicket({
                            user,
                            title: effectiveTitle,
                            issue: `Searched Sonarr indexers for "${effectiveTitle} S${effectiveSeason}E${effectiveEpisode}" (${reason}), but no releases could be grabbed (found ${releases.length} releases, all rejected).`,
                            stepsTaken: [
                                `1. Looked up episode in Sonarr: Episode ID ${targetEp.id}.`,
                                `2. Queried indexers: ${releases.length} releases returned.`,
                                `3. Guardrail check: All candidate releases failed approval.`
                            ],
                            recommendation: `Check indexers manually or adjust Sonarr quality profile / custom format rules.`
                        });
                        return {
                            success: false,
                            escalated: true,
                            ticketId: escalation.ticketId,
                            error: `Found ${releases.length} releases on indexers, but none could be grabbed. An admin ticket has been opened.`
                        };
                    }

                    // Fallback to Sonarr episode search command if release search endpoint was not available
                    await arrApiPost(matchedApp, "/api/v3/command", {
                        name: "EpisodeSearch",
                        episodeIds: [targetEp.id]
                    });
                    recordAgentGrabAction(userIdentifier, "SONARR_REPLACE", `${effectiveTitle} S${effectiveSeason}E${effectiveEpisode}`, maxGrabs);
                    return {
                        success: true,
                        releaseTitle: `${effectiveTitle} S${String(effectiveSeason).padStart(2, "0")}E${String(effectiveEpisode).padStart(2, "0")}`,
                        quality: "HDTV / WEB-DL"
                    };
                }
            }
        }

        if (effectiveSeason !== undefined) {
            await arrApiPost(matchedApp, "/api/v3/command", {
                name: "SeasonSearch",
                seriesId,
                seasonNumber: effectiveSeason
            });
            recordAgentGrabAction(userIdentifier, "SONARR_REPLACE", `${effectiveTitle} Season ${effectiveSeason}`, maxGrabs);
            return {
                success: true,
                releaseTitle: `${effectiveTitle} - Season ${effectiveSeason}`,
                quality: "HDTV / WEB-DL"
            };
        }

        await arrApiPost(matchedApp, "/api/v3/command", {
            name: "SeriesSearch",
            seriesId
        });
        recordAgentGrabAction(userIdentifier, "SONARR_REPLACE", `${effectiveTitle}`, maxGrabs);
        return {
            success: true,
            releaseTitle: `${effectiveTitle} - Season ${effectiveSeason || 1}`,
            quality: "HDTV / WEB-DL"
        };
    } catch (e: any) {
        return { success: false, error: e.message };
    }
}

/**
 * Redownloads a book or audiobook with diagnostics.
 */
export async function redownloadBookWithDiagnostics(
    title: string,
    author?: string,
    user?: any
): Promise<{ success: boolean; error?: string }> {
    const userIdentifier = user?.username || user?.email || "anonymous";

    const settings = await prisma.settings.findFirst({ where: { id: "global" } }).catch(() => null);
    const maxGrabs = settings?.aiMaxDailyGrabs ?? 3;

    const rateLimit = checkAgentRateLimit(userIdentifier, maxGrabs);
    if (!rateLimit.allowed) {
        return { success: false, error: rateLimit.reason };
    }

    try {
        const { autoDownloadBookRequest } = await import("@/app/actions");
        const { runAsServerInternal } = await import("@/lib/internal-context");
        const existingReq = await prisma.bookRequest.findFirst({
            where: { title: { contains: title } }
        });

        if (existingReq) {
            await runAsServerInternal(() => autoDownloadBookRequest(existingReq.id, existingReq.title, existingReq.author || author || ""));
            recordAgentGrabAction(userIdentifier, "BOOK_REPLACE", title, maxGrabs);
            return { success: true };
        } else {
            // Create a book request and trigger auto download
            const newReq = await prisma.bookRequest.create({
                data: {
                    title,
                    author: author || "Unknown Author",
                    requestedBy: userIdentifier,
                    status: "Searching"
                }
            });
            await runAsServerInternal(() => autoDownloadBookRequest(newReq.id, title, author || ""));
            recordAgentGrabAction(userIdentifier, "BOOK_REPLACE", title, maxGrabs);
            return { success: true };
        }
    } catch (e: any) {
        return { success: false, error: e.message };
    }
}

/**
 * Escalates an unresolved incident or failed grab to the Server Administrator.
 * Creates a high-priority Support Ticket in SQLite and sends an email via SMTP.
 */
export async function escalateToAdminTicket(params: {
    user?: any;
    title?: string;
    issue: string;
    stepsTaken: string[];
    recommendation: string;
    telemetry?: any;
}): Promise<{ success: boolean; ticketId: string }> {
    const userName = params.user?.username || "Plex User";
    const userEmail = params.user?.email || "user@domshomelab.local";

    const formattedIssue = `### 🤖 Autonomous AI Agent Escalation Report

**Target Media / Issue:** ${params.title || "Playback / Stream Issue"}
**Reported by User:** \`${userName}\` (${userEmail})
**Timestamp:** ${new Date().toLocaleString()}

---

#### 🔍 Diagnostic Finding:
${params.issue}

---

#### 🛠️ Autonomous Steps Taken by Agent:
${params.stepsTaken.map(s => `- ${s}`).join("\n")}

---

#### 💡 Recommended Server Administrator Action:
${params.recommendation}
`;

    let ticketId = "";
    try {
        const ticket = await prisma.supportTicket.create({
            data: {
                name: `[AI Agent] ${userName}`,
                email: userEmail,
                issue: formattedIssue,
                status: "Pending"
            }
        });
        ticketId = ticket.id;

        logAgentEvent("WARN", `Created Support Ticket #${ticketId} for admin review regarding "${params.title || 'Incident'}"`);

        // Send email notification to Admin if SMTP is configured
        const settings = await prisma.settings.findFirst({ where: { id: "global" } });
        if (settings?.smtpHost && settings?.smtpUser && settings?.emailNotificationsEnabled !== false) {
            try {
                const appUrl = await getAppUrl();
                const { subject, html } = await renderEmailTemplate("ticket_error_alert", {
                    name: `AI Agent (${userName})`,
                    email: userEmail,
                    pageUrl: "/",
                    errorTitle: `AI Escalation: ${params.title || "Media Issue"}`,
                    errorMessage: formattedIssue,
                    userNoteBlock: params.recommendation
                        ? `<div style="margin-top: 10px; padding-top: 10px; border-top: 1px dashed #fca5a5;"><strong>Recommendation:</strong> ${String(params.recommendation).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")}</div>`
                        : "",
                    ticketsUrl: `${appUrl}/admin/tickets`,
                    appUrl
                });

                const { sendOrQueueEmail } = await import("@/lib/email-dispatcher");
                const { resolveAdminNotificationEmails } = await import("@/lib/email-templates");
                const adminRecipients = await resolveAdminNotificationEmails(settings);
                if (adminRecipients.length > 0) {
                    await sendOrQueueEmail({
                        to: adminRecipients,
                        subject: `🚨 [AI Escalation] ${params.title || "Stream Issue"} - Action Required`,
                    html,
                    text: formattedIssue,
                    templateId: "ticket_error_alert",
                    targetUser: userName
                });
                }

                logAgentEvent("INFO", `Admin notification email dispatched or queued for ticket #${ticketId}`);
            } catch (mailErr: any) {
                logAgentEvent("WARN", `Failed to send escalation email: ${mailErr.message}`);
            }
        }
    } catch (e: any) {
        logAgentEvent("ERROR", `Failed creating escalation ticket: ${e.message}`);
        ticketId = `err-${Date.now()}`;
    }

    return {
        success: true,
        ticketId
    };
}
