"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { useTheme } from "next-themes";
import { Mail, Monitor, Moon, Smartphone, Sun } from "lucide-react";
import {
    buildPreviewEmailHtml,
    type EmailPreviewViewingMode,
    wrapInPortalarrEmailLayout,
} from "@/lib/email-layout";

interface EmailPreviewFrameProps {
    /** Either raw HTML fragment (will be wrapped in Portalarr layout) or a full HTML document */
    html: string;
    subject?: string;
    appUrl?: string;
    isFullHtmlDocument?: boolean;
    /** Optional max height class for the scroll container */
    maxHeightClassName?: string;
}

export function EmailPreviewFrame({
    html,
    subject = "Email Preview",
    appUrl,
    isFullHtmlDocument,
    maxHeightClassName = "max-h-[460px]",
}: EmailPreviewFrameProps) {
    const { resolvedTheme } = useTheme();
    const [viewingMode, setViewingMode] = useState<EmailPreviewViewingMode>(
        resolvedTheme === "light" ? "light" : "dark"
    );
    const [viewport, setViewport] = useState<"desktop" | "mobile">("desktop");
    const [frameHeight, setFrameHeight] = useState<number>(360);
    const iframeRef = useRef<HTMLIFrameElement | null>(null);

    useEffect(() => {
        if (resolvedTheme === "light" || resolvedTheme === "dark") {
            setViewingMode(resolvedTheme);
        }
    }, [resolvedTheme]);

    const wrappedDoc = useMemo(() => {
        const raw = html || "";
        const alreadyDoc = isFullHtmlDocument || /<html[\s>]/i.test(raw) || /<!DOCTYPE/i.test(raw);
        if (alreadyDoc) return raw;
        return wrapInPortalarrEmailLayout({
            title: subject || "Email Preview",
            contentHtml: raw,
            appUrl: appUrl || (typeof window !== "undefined" ? window.location.origin : "https://home.domshomelab.com"),
        });
    }, [html, subject, appUrl, isFullHtmlDocument]);

    const previewSrcDoc = useMemo(
        () => buildPreviewEmailHtml(wrappedDoc, viewingMode, subject),
        [wrappedDoc, viewingMode, subject]
    );

    const handleFrameLoad = () => {
        const el = iframeRef.current;
        if (!el) return;
        try {
            const doc = el.contentDocument;
            if (!doc) return;
            const measured = Math.max(
                doc.body?.scrollHeight || 0,
                doc.documentElement?.scrollHeight || 0,
                280
            );
            setFrameHeight(measured + 12);
        } catch {
            // Fallback height if frame access is unavailable
        }
    };

    return (
        <div className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 rounded-lg bg-muted/60 dark:bg-black/30 border border-border/60 text-xs">
                <div className="flex flex-wrap items-center gap-1">
                    <span className="text-[11px] font-medium text-muted-foreground mr-1">Viewing Style:</span>
                    <button
                        type="button"
                        onClick={() => setViewingMode("light")}
                        className={`inline-flex items-center gap-1 px-2 py-1 rounded-md text-[11px] font-semibold border transition-colors cursor-pointer ${
                            viewingMode === "light"
                                ? "bg-amber-500/15 text-amber-800 dark:text-amber-300 border-amber-500/40"
                                : "bg-background/60 text-muted-foreground border-border/60 hover:text-foreground"
                        }`}
                    >
                        <Sun className="h-3 w-3" />
                        Light
                    </button>
                    <button
                        type="button"
                        onClick={() => setViewingMode("dark")}
                        className={`inline-flex items-center gap-1 px-2 py-1 rounded-md text-[11px] font-semibold border transition-colors cursor-pointer ${
                            viewingMode === "dark"
                                ? "bg-amber-500/15 text-amber-800 dark:text-amber-300 border-amber-500/40"
                                : "bg-background/60 text-muted-foreground border-border/60 hover:text-foreground"
                        }`}
                    >
                        <Moon className="h-3 w-3" />
                        Dark
                    </button>
                    <button
                        type="button"
                        onClick={() => setViewingMode("outlook-dark")}
                        className={`inline-flex items-center gap-1 px-2 py-1 rounded-md text-[11px] font-semibold border transition-colors cursor-pointer ${
                            viewingMode === "outlook-dark"
                                ? "bg-sky-500/15 text-sky-800 dark:text-sky-300 border-sky-500/40"
                                : "bg-background/60 text-muted-foreground border-border/60 hover:text-foreground"
                        }`}
                    >
                        <Mail className="h-3 w-3" />
                        Outlook Dark
                    </button>
                </div>

                <div className="flex items-center gap-1">
                    <button
                        type="button"
                        onClick={() => setViewport("desktop")}
                        className={`inline-flex items-center gap-1 px-2 py-1 rounded-md text-[11px] font-semibold border transition-colors cursor-pointer ${
                            viewport === "desktop"
                                ? "bg-sky-500/15 text-sky-800 dark:text-sky-300 border-sky-500/40"
                                : "bg-background/60 text-muted-foreground border-border/60 hover:text-foreground"
                        }`}
                    >
                        <Monitor className="h-3 w-3" />
                        Desktop
                    </button>
                    <button
                        type="button"
                        onClick={() => setViewport("mobile")}
                        className={`inline-flex items-center gap-1 px-2 py-1 rounded-md text-[11px] font-semibold border transition-colors cursor-pointer ${
                            viewport === "mobile"
                                ? "bg-sky-500/15 text-sky-800 dark:text-sky-300 border-sky-500/40"
                                : "bg-background/60 text-muted-foreground border-border/60 hover:text-foreground"
                        }`}
                    >
                        <Smartphone className="h-3 w-3" />
                        Mobile (375px)
                    </button>
                </div>
            </div>

            <div
                className={`${maxHeightClassName} overflow-y-auto rounded-lg border border-border/60 ${
                    viewingMode === "light" ? "bg-[#f1f5f9]" : "bg-[#0b0c10]"
                } p-2 sm:p-3`}
            >
                <div
                    className={`mx-auto transition-all duration-200 ${
                        viewport === "mobile" ? "w-full max-w-[375px]" : "w-full"
                    }`}
                >
                    <iframe
                        ref={iframeRef}
                        title={subject || "Email Preview"}
                        srcDoc={previewSrcDoc}
                        sandbox="allow-same-origin allow-popups allow-popups-to-escape-sandbox"
                        onLoad={handleFrameLoad}
                        style={{ height: `${frameHeight}px` }}
                        className="w-full border-0 rounded-md bg-transparent block"
                    />
                </div>
            </div>
        </div>
    );
}
