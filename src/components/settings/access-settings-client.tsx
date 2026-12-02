"use client";

import Link from "next/link";
import { useState, useEffect, useRef } from "react";
import { EmailPreviewFrame } from "@/components/email-preview-frame";
import { UnsavedChangesPrompt, CustomPendingNavigation } from "@/components/ui/unsaved-changes-prompt";
import { 
    getAppUsers, 
    createAppUser, 
    deleteAppUser, 
    approveAppUser, 
    rejectAppUser, 
    syncPlexFriendsAction, 
    updateAppUserRole, 
    updateAppUserKindleEmail, updateAppUserEmail, 
    updateAppUserName,
    adminResetUserPassword, 
    approveAllPendingAppUsers,
    fetchPlexServerLibraries,
    fetchUserPlexLibrariesAction,
    updateUserPlexLibraries,
    setUserTrialOrSubscription,
    markUserConverted,
    getReferralStats,
    getPaymentAndTrialSettings,
    savePaymentAndTrialSettings,
    updateUserMembershipTierAction,
    toggleUserAddonAdminAction,
    toggleAdminAddonAvailabilityAction,
    getAvailableAddonsAction,
    restoreAllUsersPlexAccessAction,
    forceRevokePlexAccessAction,
    getAdminApprovalsAction,
    getAdminApprovalCountsAction,
    approveAdminApprovalAction,
    rejectAdminApprovalAction,
    resendApprovalNotificationAction,
    bulkApproveAdminApprovalsAction,
    bulkRejectAdminApprovalsAction,
    restageAdminApprovalEmailAction,
    bulkRestagePendingEmailsAction,
    getApprovalSettingsAction,
    saveApprovalSettingsAction,
    bulkSetUsersTrialOrSubscriptionAction,
    creditUserReferralAction,
    unlinkUserReferralAction,
    sendSubscriptionRenewalReminderAction,
    getUserRenewalSummaryAction,
    getEmailTemplatesAction
} from "@/app/actions";
import { changeUserPassword, impersonateUserAction } from "@/app/auth-actions";
import { calculateProratedBilling } from "@/lib/prorated-billing";
import { calculateUserRenewalSummary } from "@/lib/referral-rewards";
import { fetchJsonWithTimeout, isStaleDeploymentError, triggerDeploymentRecoveryReload, withTimeout } from "@/lib/client-recovery";
import { Card, CardHeader, CardTitle, CardDescription, CardContent, CardFooter } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Switch } from "@/components/ui/switch";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Tabs, TabsList, TabsTrigger, TabsContent } from "@/components/ui/tabs";
import { Badge } from "@/components/ui/badge";
import { 
    UserCheck, Trash2, UserPlus, Shield, User, Mail, MailCheck, CheckCircle2, XCircle, 
    Clock, Play, RefreshCw, Loader2, KeyRound, Search, CheckCheck, Send, Edit2,
    Layers, Timer, Gift, Trophy, DollarSign, CreditCard, Sparkles, AlertTriangle,
    FolderCheck, ShieldAlert, Check, Users, ArrowUpRight, Copy, Calculator, Calendar, Monitor, Server, PauseCircle, SlidersHorizontal, ArrowUpDown,
    Eye, Music, BookOpen, Tv, Baby, X, CalendarClock, Zap, BellRing, Gamepad2, Filter, Headphones
} from "lucide-react";
import { DiscordMemberManagerModal } from "@/components/discord-member-manager-modal";
import {
    adminLinkUserByHandleAction,
    syncUserRoleToDiscordAction,
    unlinkUserFromDiscordAction
} from "@/app/discord-actions";
import { 
    getNextRenewalReminderInfo, 
    parseReminderDays, 
    formatReminderDays, 
    DEFAULT_YEARLY_REMINDER_DAYS, 
    DEFAULT_MONTHLY_REMINDER_DAYS 
} from "@/lib/subscription-reminders";
import { updateUserSubscriptionCadenceAction } from "@/app/payment-actions";
import { format, differenceInDays } from "date-fns";
import PaymentEmailManager from "@/components/payment-email-manager";
import SentEmailAuditLog from "@/components/sent-email-audit-log";
import CloudflarePolicyCard from "@/components/cloudflare-policy-card";

interface AccessSettingsPageProps {
    initialTab?: string;
    onTabChange?: (tab: string) => void;
}

export default function AccessSettingsPage({ initialTab, onTabChange }: AccessSettingsPageProps = {}) {
    const [activeTab, setActiveTab] = useState(initialTab || "users");
    const [users, setUsers] = useState<any[]>([]);
    const [loading, setLoading] = useState(true);
    const [usersError, setUsersError] = useState<string | null>(null);
    const [syncingPlex, setSyncingPlex] = useState(false);
    const [syncMessage, setSyncMessage] = useState("");
    const [restoringAccess, setRestoringAccess] = useState(false);
    const [restoreStatusMsg, setRestoreStatusMsg] = useState("");
    const [filterStatus, setFilterStatus] = useState<"ALL" | "PENDING" | "APPROVED" | "TRIAL" | "INACTIVE">("ALL");
    const [searchQuery, setSearchQuery] = useState("");
    type UserSortOption = "last_login" | "last_login_desc" | "last_login_asc" | "username" | "username_asc" | "username_desc" | "last_joined" | "joined" | "joined_desc" | "joined_asc" | "name" | "name_asc" | "expiration" | "expiration_asc" | "expiration_desc" | "status" | "status_asc";
    const [sortBy, setSortBy] = useState<UserSortOption>("joined_desc");

    const normalizeSortKey = (raw: string | null | undefined): UserSortOption => {
        if (!raw) return "joined_desc";
        if (raw === "last_joined" || raw === "joined" || raw === "joined_desc") return "joined_desc";
        if (raw === "joined_asc") return "joined_asc";
        if (raw === "last_login" || raw === "last_login_desc") return "last_login_desc";
        if (raw === "last_login_asc") return "last_login_asc";
        if (raw === "username" || raw === "username_asc") return "username_asc";
        if (raw === "username_desc") return "username_desc";
        if (raw === "name" || raw === "name_asc") return "name_asc";
        if (raw === "expiration" || raw === "expiration_asc") return "expiration_asc";
        if (raw === "expiration_desc") return "expiration_desc";
        if (raw === "status" || raw === "status_asc") return "status_asc";
        return "joined_desc";
    };

    useEffect(() => {
        if (typeof window !== "undefined") {
            const savedSort = localStorage.getItem("user-directory-sort");
            if (savedSort) {
                setSortBy(normalizeSortKey(savedSort));
            }
        }
    }, []);

    const handleSortChange = (newSort: string) => {
        const normalized = normalizeSortKey(newSort);
        setSortBy(normalized);
        if (typeof window !== "undefined") {
            localStorage.setItem("user-directory-sort", normalized);
        }
    };
    const [showDiscordModal, setShowDiscordModal] = useState(false);

    // Plex Libraries & Shares state
    const [serverLibraries, setServerLibraries] = useState<any[]>([]);
    const [loadingLibraries, setLoadingLibraries] = useState(false);

    // Manage Libraries Modal state
    const [libModalUser, setLibModalUser] = useState<any | null>(null);
    const [userSelectedKeys, setUserSelectedKeys] = useState<string[]>([]);
    const [loadingUserLibs, setLoadingUserLibs] = useState(false);
    const [savingUserLibs, setSavingUserLibs] = useState(false);
    const [libSuccessMsg, setLibSuccessMsg] = useState("");
    const [libErrMsg, setLibErrMsg] = useState("");

    // Suspended User Activation Confirmation Modal state
    const [showActivationPrompt, setShowActivationPrompt] = useState(false);
    const [pendingLibSaveKeys, setPendingLibSaveKeys] = useState<string[]>([]);
    const [selectedActivationType, setSelectedActivationType] = useState<"APPROVED" | "TRIAL" | "CUSTOM_TRIAL" | "7_DAYS_TRIAL" | "14_DAYS_TRIAL" | "30_DAYS" | "REST_OF_YEAR" | "KEEP_SUSPENDED">("APPROVED");
    const [activationPromptCustomDays, setActivationPromptCustomDays] = useState<number>(7);

    // Pending Trial / Subscription Activation awaiting library selection
    const [pendingTrialActivation, setPendingTrialActivation] = useState<{
        user: any;
        type: "TRIAL" | "CUSTOM_TRIAL" | "7_DAYS_TRIAL" | "14_DAYS_TRIAL" | "REST_OF_YEAR" | "30_DAYS" | "1_YEAR" | "PERMANENT" | "CUSTOM";
        customDateOrDays?: string | number;
    } | null>(null);

    // Manage Trial / Subscription Modal state
    const [subModalUser, setSubModalUser] = useState<any | null>(null);
    const [showCustomTrialScreen, setShowCustomTrialScreen] = useState(false);
    const [customTrialDaysInput, setCustomTrialDaysInput] = useState<number>(7);
    const [subActionLoading, setSubActionLoading] = useState(false);
    const [subSuccessMsg, setSubSuccessMsg] = useState("");
    const [subErrMsg, setSubErrMsg] = useState("");

    // Discord Account Linking State for subModalUser
    const [adminDiscordInput, setAdminDiscordInput] = useState("");
    const [discordLinkLoading, setDiscordLinkLoading] = useState(false);
    const [discordLinkMsg, setDiscordLinkMsg] = useState("");
    const [discordLinkErr, setDiscordLinkErr] = useState("");

    // Bulk User Selection & Action state
    const [selectedUserIds, setSelectedUserIds] = useState<string[]>([]);
    const [bulkUpdating, setBulkUpdating] = useState(false);
    const [bulkSuccessMsg, setBulkSuccessMsg] = useState("");
    const [bulkErrMsg, setBulkErrMsg] = useState("");
    const [showBulkCustomModal, setShowBulkCustomModal] = useState(false);
    const [bulkCustomDate, setBulkCustomDate] = useState("");

    // Referral Stats & Leaderboard state
    const [referralStats, setReferralStats] = useState<any>(null);
    const [loadingReferrals, setLoadingReferrals] = useState(false);

    // Referral Credit Modal state
    const [showCreditReferralModal, setShowCreditReferralModal] = useState(false);
    const [creditReferrerId, setCreditReferrerId] = useState("");
    const [creditReferredId, setCreditReferredId] = useState("");
    const [creditExtendExpiry, setCreditExtendExpiry] = useState(false);
    const [creditBonusMonths, setCreditBonusMonths] = useState<number>(0);
    const [creditAdminNotes, setCreditAdminNotes] = useState("");
    const [submittingCredit, setSubmittingCredit] = useState(false);
    const [creditSuccessMsg, setCreditSuccessMsg] = useState("");
    const [creditErrMsg, setCreditErrMsg] = useState("");
    const [sendingReminderUserId, setSendingReminderUserId] = useState<string | null>(null);
    const [reminderSuccessMsg, setReminderSuccessMsg] = useState("");
    const [reminderErrMsg, setReminderErrMsg] = useState("");

    // Payment & Onboarding Defaults state
    const [paymentSettings, setPaymentSettings] = useState({
        defaultTrialDays: 14,
        defaultPlexLibraries: "",
        defaultTrialPlexLibraries: "",
        defaultKidsPlexLibraries: "",
        paymentPaypal: "",
        paymentVenmo: "",
        paymentCashApp: "",
        paymentZelle: "",
        paymentInstructions: "",
        subscriptionPrice: "$180 / year",
        yearlyPrice: 180,
        monthlyPrice: 17.50,
        tier2YearlyPrice: 240,
        tier2MonthlyPrice: 25,
        availableAddons: null as string | null,
        renewalMonth: 1,
        renewalDay: 1,
        billingType: "YEARLY_PRORATED",
        requireReferralForSignup: false,
        discordInviteUrl: "",
        subscriptionGracePeriodDays: 3,
        membershipTiersEnabled: true,
        autoSuspendExpiredAccounts: false,
        yearlyRenewalReminderDays: "60,30,14,3,1",
        monthlyRenewalReminderDays: "7,3,1"
    });
    const [defaultSelectedKeys, setDefaultSelectedKeys] = useState<string[]>([]);
    const [defaultTrialSelectedKeys, setDefaultTrialSelectedKeys] = useState<string[]>([]);
    const [defaultKidsSelectedKeys, setDefaultKidsSelectedKeys] = useState<string[]>([]);
    const [adminAddonsCatalog, setAdminAddonsCatalog] = useState<any[]>([]);
    const [togglingAdminAddonId, setTogglingAdminAddonId] = useState<string | null>(null);
    const [savingSettings, setSavingSettings] = useState(false);
    const [settingsSuccessMsg, setSettingsSuccessMsg] = useState("");
    const [settingsErrMsg, setSettingsErrMsg] = useState("");

    const initialPaymentSettingsRef = useRef<{
        paymentSettings: any;
        defaultSelectedKeys: string[];
        defaultTrialSelectedKeys: string[];
        defaultKidsSelectedKeys: string[];
    } | null>(null);
    const [customPendingNav, setCustomPendingNav] = useState<CustomPendingNavigation | null>(null);

    const areArraysEqual = (a: string[] = [], b: string[] = []) => {
        if (a.length !== b.length) return false;
        const sortedA = [...a].sort();
        const sortedB = [...b].sort();
        return sortedA.every((val, idx) => val === sortedB[idx]);
    };

    const isPricingDirty = Boolean(initialPaymentSettingsRef.current && (
        paymentSettings.defaultTrialDays !== initialPaymentSettingsRef.current.paymentSettings.defaultTrialDays ||
        paymentSettings.subscriptionPrice !== initialPaymentSettingsRef.current.paymentSettings.subscriptionPrice ||
        paymentSettings.yearlyPrice !== initialPaymentSettingsRef.current.paymentSettings.yearlyPrice ||
        paymentSettings.monthlyPrice !== initialPaymentSettingsRef.current.paymentSettings.monthlyPrice ||
        (paymentSettings.tier2YearlyPrice ?? 240) !== (initialPaymentSettingsRef.current.paymentSettings.tier2YearlyPrice ?? 240) ||
        (paymentSettings.tier2MonthlyPrice ?? 25) !== (initialPaymentSettingsRef.current.paymentSettings.tier2MonthlyPrice ?? 25) ||
        paymentSettings.renewalMonth !== initialPaymentSettingsRef.current.paymentSettings.renewalMonth ||
        paymentSettings.renewalDay !== initialPaymentSettingsRef.current.paymentSettings.renewalDay ||
        paymentSettings.billingType !== initialPaymentSettingsRef.current.paymentSettings.billingType ||
        (paymentSettings.membershipTiersEnabled ?? true) !== (initialPaymentSettingsRef.current.paymentSettings.membershipTiersEnabled ?? true)
    ));

    const isPaymentMethodsDirty = Boolean(initialPaymentSettingsRef.current && (
        (paymentSettings.paymentPaypal || "") !== (initialPaymentSettingsRef.current.paymentSettings.paymentPaypal || "") ||
        (paymentSettings.paymentVenmo || "") !== (initialPaymentSettingsRef.current.paymentSettings.paymentVenmo || "") ||
        (paymentSettings.paymentCashApp || "") !== (initialPaymentSettingsRef.current.paymentSettings.paymentCashApp || "") ||
        (paymentSettings.paymentZelle || "") !== (initialPaymentSettingsRef.current.paymentSettings.paymentZelle || "") ||
        (paymentSettings.paymentInstructions || "") !== (initialPaymentSettingsRef.current.paymentSettings.paymentInstructions || "") ||
        (paymentSettings.discordInviteUrl || "") !== (initialPaymentSettingsRef.current.paymentSettings.discordInviteUrl || "") ||
        (paymentSettings.subscriptionGracePeriodDays ?? 3) !== (initialPaymentSettingsRef.current.paymentSettings.subscriptionGracePeriodDays ?? 3) ||
        (paymentSettings.autoSuspendExpiredAccounts ?? false) !== (initialPaymentSettingsRef.current.paymentSettings.autoSuspendExpiredAccounts ?? false) ||
        (paymentSettings.requireReferralForSignup ?? false) !== (initialPaymentSettingsRef.current.paymentSettings.requireReferralForSignup ?? false)
    ));

    const isDefaultLibrariesDirty = Boolean(initialPaymentSettingsRef.current && (
        !areArraysEqual(defaultSelectedKeys, initialPaymentSettingsRef.current.defaultSelectedKeys) ||
        !areArraysEqual(defaultTrialSelectedKeys, initialPaymentSettingsRef.current.defaultTrialSelectedKeys) ||
        !areArraysEqual(defaultKidsSelectedKeys, initialPaymentSettingsRef.current.defaultKidsSelectedKeys)
    ));

    const isReminderTimingsDirty = Boolean(initialPaymentSettingsRef.current && (
        (paymentSettings.yearlyRenewalReminderDays || "60,30,14,3,1") !== (initialPaymentSettingsRef.current.paymentSettings.yearlyRenewalReminderDays || "60,30,14,3,1") ||
        (paymentSettings.monthlyRenewalReminderDays || "7,3,1") !== (initialPaymentSettingsRef.current.paymentSettings.monthlyRenewalReminderDays || "7,3,1")
    ));

    const unsavedSections: string[] = [];
    if (isPricingDirty) unsavedSections.push("Subscription & Trial Pricing");
    if (isPaymentMethodsDirty) unsavedSections.push("Payment Methods & Policy");
    if (isReminderTimingsDirty) unsavedSections.push("Renewal Reminder Timings");
    if (isDefaultLibrariesDirty) unsavedSections.push("Default Plex Libraries");

    const hasUnsavedChanges = unsavedSections.length > 0;

    const handleDiscardAll = () => {
        if (!initialPaymentSettingsRef.current) return;
        const init = initialPaymentSettingsRef.current;
        setPaymentSettings({ ...init.paymentSettings });
        setDefaultSelectedKeys([...init.defaultSelectedKeys]);
        setDefaultTrialSelectedKeys([...init.defaultTrialSelectedKeys]);
        setDefaultKidsSelectedKeys([...init.defaultKidsSelectedKeys]);
    };

    // Change Password state
    const [passCurrent, setPassCurrent] = useState("");
    const [passNew, setPassNew] = useState("");
    const [passMsg, setPassMsg] = useState("");
    const [passErr, setPassErr] = useState("");
    const [passLoading, setPassLoading] = useState(false);

    // Admin Reset Password state for target user
    const [resetModalUserId, setResetModalUserId] = useState<string | null>(null);
    const [adminNewPass, setAdminNewPass] = useState("");
    const [adminResetMsg, setAdminResetMsg] = useState("");
    const [adminResetErr, setAdminResetErr] = useState("");
    const [adminResetLoading, setAdminResetLoading] = useState(false);

    // Inline Edit Kindle Email state
    const [editingEmailUserId, setEditingEmailUserId] = useState<string | null>(null);
    const [userEmailInput, setUserEmailInput] = useState("");
    const [editingKindleUserId, setEditingKindleUserId] = useState<string | null>(null);
    const [kindleEmailInput, setKindleEmailInput] = useState("");

    // Inline Edit Real Name state
    const [editingNameUserId, setEditingNameUserId] = useState<string | null>(null);
    const [nameInput, setNameInput] = useState("");

    // Impersonation state
    const [impersonatingUserId, setImpersonatingUserId] = useState<string | null>(null);

    // Admin Approval Queue State
    const [approvals, setApprovals] = useState<any[]>([]);
    const [approvalCounts, setApprovalCounts] = useState({ pendingCount: 0, approvedCount: 0, rejectedCount: 0, totalCount: 0 });
    const [sentEmailsTotalCount, setSentEmailsTotalCount] = useState<number>(0);
    const [loadingApprovals, setLoadingApprovals] = useState(false);
    const [approvalFilterStatus, setApprovalFilterStatus] = useState<"ALL" | "PENDING" | "APPROVED" | "REJECTED">("PENDING");
    const [approvalFilterType, setApprovalFilterType] = useState<"ALL" | "EMAIL" | "PLEX_ACCESS_GRANT" | "PLEX_ACCESS_REVOKE">("ALL");
    const [approvalSettings, setApprovalSettings] = useState({ 
        requireApprovalForPlexChanges: true, 
        requireApprovalForEmails: true,
        emailApprovalPolicy: {} as Record<string, boolean>,
        notifyAdminOnPendingApproval: true,
        adminApprovalDiscordNotify: true,
        adminApprovalEmailNotify: true
    });
    const [savingApprovalSettings, setSavingApprovalSettings] = useState(false);
    const [processingApprovalId, setProcessingApprovalId] = useState<string | null>(null);
    const [emailPreviewApproval, setEmailPreviewApproval] = useState<any | null>(null);
    const [approvalSuccessMsg, setApprovalSuccessMsg] = useState("");
    const [approvalErrMsg, setApprovalErrMsg] = useState("");
    const [selectedApprovalIds, setSelectedApprovalIds] = useState<string[]>([]);
    const [emailTemplatesList, setEmailTemplatesList] = useState<any[]>([]);
    const [loadingEmailTemplates, setLoadingEmailTemplates] = useState(false);
    const [emailTemplateSearch, setEmailTemplateSearch] = useState("");
    const [emailTemplateCategory, setEmailTemplateCategory] = useState<string>("ALL");

    const loadApprovalCounts = async () => {
        try {
            const counts = await getAdminApprovalCountsAction();
            if (counts && counts.success) {
                setApprovalCounts(prev => ({ ...prev, pendingCount: counts.pendingCount, totalCount: counts.totalCount }));
            }
        } catch (e) {
            console.error("loadApprovalCounts error:", e);
        }
    };

    const loadEmailTemplates = async () => {
        setLoadingEmailTemplates(true);
        try {
            const payload = await fetchJsonWithTimeout<{ templates?: { success?: boolean; templates?: any[] } }>(
                "/api/admin/approvals?status=PENDING&type=ALL&page=1&pageSize=1&includeTemplates=1",
                {},
                15000
            );
            const res = payload?.templates;
            if (res && res.success && res.templates) {
                setEmailTemplatesList(res.templates);
            } else {
                setEmailTemplatesList([]);
            }
        } catch (e) {
            if (isStaleDeploymentError(e)) triggerDeploymentRecoveryReload();
            console.error("loadEmailTemplates error:", e);
        } finally {
            setLoadingEmailTemplates(false);
        }
    };

    const loadApprovals = async (includeTemplates = false) => {
        setLoadingApprovals(true);
        if (includeTemplates) setLoadingEmailTemplates(true);
        try {
            const params = new URLSearchParams({
                status: approvalFilterStatus,
                type: approvalFilterType,
                page: "1",
                pageSize: "50",
                includeTemplates: includeTemplates ? "1" : "0",
            });
            const payload = await fetchJsonWithTimeout<{
                approvals?: any;
                approvalSettings?: any;
                templates?: { success?: boolean; templates?: any[] } | null;
            }>(`/api/admin/approvals?${params.toString()}`, {}, 15000);

            const res = payload?.approvals;
            if (res && res.success && res.approvals) {
                setApprovals(res.approvals);
                setApprovalCounts({
                    pendingCount: res.pendingCount || 0,
                    approvedCount: res.approvedCount || 0,
                    rejectedCount: res.rejectedCount || 0,
                    totalCount: res.totalCount || 0
                });
            }

            const settingsRes = payload?.approvalSettings;
            if (settingsRes && settingsRes.success) {
                setApprovalSettings({
                    requireApprovalForPlexChanges: settingsRes.requireApprovalForPlexChanges ?? true,
                    requireApprovalForEmails: settingsRes.requireApprovalForEmails ?? true,
                    emailApprovalPolicy: settingsRes.emailApprovalPolicy || {},
                    notifyAdminOnPendingApproval: settingsRes.notifyAdminOnPendingApproval ?? true,
                    adminApprovalDiscordNotify: settingsRes.adminApprovalDiscordNotify ?? true,
                    adminApprovalEmailNotify: settingsRes.adminApprovalEmailNotify ?? true
                });
            }

            if (includeTemplates) {
                const tplRes = payload?.templates;
                if (tplRes && tplRes.success && tplRes.templates) {
                    setEmailTemplatesList(tplRes.templates);
                } else {
                    setEmailTemplatesList([]);
                }
            }
        } catch (e: any) {
            if (isStaleDeploymentError(e)) triggerDeploymentRecoveryReload();
            console.error("loadApprovals error:", e);
        } finally {
            setLoadingApprovals(false);
            if (includeTemplates) setLoadingEmailTemplates(false);
        }
    };

    const handleApproveItem = async (id: string) => {
        setProcessingApprovalId(id);
        setApprovalSuccessMsg("");
        setApprovalErrMsg("");
        try {
            const res = await approveAdminApprovalAction(id);
            if (res.success) {
                setApprovalSuccessMsg(res.message || "Approved successfully!");
                loadApprovals();
                loadUsers();
            } else {
                setApprovalErrMsg(res.error || "Approval failed.");
            }
        } catch (e: any) {
            setApprovalErrMsg(e.message || "Approval failed.");
        } finally {
            setProcessingApprovalId(null);
        }
    };

    const handleNotifyAdmins = async (id: string) => {
        setProcessingApprovalId(id);
        setApprovalSuccessMsg("");
        setApprovalErrMsg("");
        try {
            const res = await resendApprovalNotificationAction(id);
            if (res.success) {
                setApprovalSuccessMsg(res.message || "Alert dispatched!");
            } else {
                setApprovalErrMsg(res.error || "Failed to dispatch alert.");
            }
        } catch (e: any) {
            setApprovalErrMsg(e.message || "Failed to dispatch alert.");
        } finally {
            setProcessingApprovalId(null);
        }
    };

    const handleRejectItem = async (id: string, reason?: string) => {
        setProcessingApprovalId(id);
        setApprovalSuccessMsg("");
        setApprovalErrMsg("");
        try {
            const res = await rejectAdminApprovalAction(id, reason);
            if (res.success) {
                setApprovalSuccessMsg(res.message || "Rejected successfully.");
                loadApprovals();
            } else {
                setApprovalErrMsg(res.error || "Rejection failed.");
            }
        } catch (e: any) {
            setApprovalErrMsg(e.message || "Rejection failed.");
        } finally {
            setProcessingApprovalId(null);
        }
    };

    const handleBulkApprove = async (overrideIds?: string[]) => {
        const targetIds = Array.isArray(overrideIds) ? overrideIds : selectedApprovalIds;
        if (targetIds.length === 0) return;
        setLoadingApprovals(true);
        try {
            const res = await bulkApproveAdminApprovalsAction(targetIds);
            if (res.success) {
                setApprovalSuccessMsg(res.message || "Selected items approved.");
                setSelectedApprovalIds(prev => prev.filter(id => !targetIds.includes(id)));
                loadApprovals();
                loadUsers();
            } else {
                setApprovalErrMsg(res.error || "Bulk approval failed.");
            }
        } catch (e: any) {
            setApprovalErrMsg(e.message || "Bulk approval failed.");
        } finally {
            setLoadingApprovals(false);
        }
    };

    const handleBulkReject = async (overrideIds?: string[]) => {
        const targetIds = Array.isArray(overrideIds) ? overrideIds : selectedApprovalIds;
        if (targetIds.length === 0) return;
        setLoadingApprovals(true);
        try {
            const res = await bulkRejectAdminApprovalsAction(targetIds);
            if (res.success) {
                setApprovalSuccessMsg(res.message || "Selected items rejected.");
                setSelectedApprovalIds(prev => prev.filter(id => !targetIds.includes(id)));
                loadApprovals();
            } else {
                setApprovalErrMsg(res.error || "Bulk rejection failed.");
            }
        } catch (e: any) {
            setApprovalErrMsg(e.message || "Bulk rejection failed.");
        } finally {
            setLoadingApprovals(false);
        }
    };

    const handleRestageEmail = async (id: string) => {
        setProcessingApprovalId(id);
        setApprovalSuccessMsg("");
        setApprovalErrMsg("");
        try {
            const res = await restageAdminApprovalEmailAction(id);
            if (res.success) {
                setApprovalSuccessMsg(res.message || "Email re-rendered and restaged successfully.");
                if (emailPreviewApproval?.id === id && res.approval) {
                    setEmailPreviewApproval(res.approval);
                }
                loadApprovals();
            } else {
                setApprovalErrMsg(res.error || "Failed to re-render staged email.");
            }
        } catch (e: any) {
            setApprovalErrMsg(e.message || "Failed to re-render staged email.");
        } finally {
            setProcessingApprovalId(null);
        }
    };

    const handleBulkRestageEmails = async (ids: string[]) => {
        if (ids.length === 0) return;
        setLoadingApprovals(true);
        setApprovalSuccessMsg("");
        setApprovalErrMsg("");
        try {
            const res = await bulkRestagePendingEmailsAction(ids);
            if (res.success) {
                setApprovalSuccessMsg(res.message || "Pending emails re-rendered.");
                if (res.failedCount && res.failedCount > 0 && res.errors?.length) {
                    setApprovalErrMsg(`${res.failedCount} skipped: ${res.errors[0]}`);
                }
                loadApprovals();
            } else {
                setApprovalErrMsg(res.error || "Bulk email re-render failed.");
            }
        } catch (e: any) {
            setApprovalErrMsg(e.message || "Bulk email re-render failed.");
        } finally {
            setLoadingApprovals(false);
        }
    };

    const handleToggleApprovalSetting = async (
        key: "requireApprovalForPlexChanges" | "requireApprovalForEmails" | "notifyAdminOnPendingApproval" | "adminApprovalDiscordNotify" | "adminApprovalEmailNotify",
        value: boolean
    ) => {
        setSavingApprovalSettings(true);
        try {
            const updated = { ...approvalSettings, [key]: value };
            setApprovalSettings(updated);
            const res = await saveApprovalSettingsAction(updated);
            if (res.success) {
                setApprovalSuccessMsg(res.message || "Settings updated.");
                setTimeout(() => setApprovalSuccessMsg(""), 3500);
            } else {
                setApprovalErrMsg(res.error || "Failed to update settings.");
            }
        } catch (e: any) {
            setApprovalErrMsg(e.message || "Failed to update settings.");
        } finally {
            setSavingApprovalSettings(false);
        }
    };

    const handleToggleEmailTemplateApproval = async (templateId: string, required: boolean) => {
        setSavingApprovalSettings(true);
        try {
            const updatedPolicy = {
                ...(approvalSettings.emailApprovalPolicy || {}),
                [templateId]: required
            };
            const updated = {
                ...approvalSettings,
                emailApprovalPolicy: updatedPolicy
            };
            setApprovalSettings(updated);
            const res = await saveApprovalSettingsAction(updated);
            if (res.success) {
                setApprovalSuccessMsg(
                    required 
                        ? `Admin approval is now required for ${templateId}.` 
                        : `${templateId} will now auto-send via SMTP without admin approval.`
                );
                setTimeout(() => setApprovalSuccessMsg(""), 3500);
            } else {
                setApprovalErrMsg(res.error || "Failed to update email policy.");
            }
        } catch (e: any) {
            setApprovalErrMsg(e.message || "Failed to update email policy.");
        } finally {
            setSavingApprovalSettings(false);
        }
    };

    const handleApplyKindleAutoSendPreset = async () => {
        setSavingApprovalSettings(true);
        try {
            const updatedPolicy = {
                ...(approvalSettings.emailApprovalPolicy || {}),
                "kindle_delivery": false,
                "kindle_success": false,
                "kindle_failed": false
            };
            const updated = {
                ...approvalSettings,
                emailApprovalPolicy: updatedPolicy
            };
            setApprovalSettings(updated);
            const res = await saveApprovalSettingsAction(updated);
            if (res.success) {
                setApprovalSuccessMsg("Kindle book deliveries set to auto-send via SMTP without approval!");
                setTimeout(() => setApprovalSuccessMsg(""), 3500);
            } else {
                setApprovalErrMsg(res.error || "Failed to update email policy.");
            }
        } catch (e: any) {
            setApprovalErrMsg(e.message || "Failed to update email policy.");
        } finally {
            setSavingApprovalSettings(false);
        }
    };

    const handleSetAllEmailApprovals = async (required: boolean) => {
        setSavingApprovalSettings(true);
        try {
            const updatedPolicy: Record<string, boolean> = {};
            for (const t of emailTemplatesList) {
                updatedPolicy[t.id] = required;
            }
            const updated = {
                ...approvalSettings,
                emailApprovalPolicy: updatedPolicy
            };
            setApprovalSettings(updated);
            const res = await saveApprovalSettingsAction(updated);
            if (res.success) {
                setApprovalSuccessMsg(
                    required 
                        ? "All outgoing emails now require admin approval." 
                        : "All outgoing emails will auto-send via SMTP without approval."
                );
                setTimeout(() => setApprovalSuccessMsg(""), 3500);
            } else {
                setApprovalErrMsg(res.error || "Failed to update email policies.");
            }
        } catch (e: any) {
            setApprovalErrMsg(e.message || "Failed to update email policies.");
        } finally {
            setSavingApprovalSettings(false);
        }
    };

    const loadUsers = async () => {
        setLoading(true);
        setUsersError(null);
        const safetyUnlock = setTimeout(() => {
            setLoading(false);
        }, 13000);
        try {
            const payload = await fetchJsonWithTimeout<{ users?: any[]; error?: string }>("/api/users", {}, 12000);
            setUsers(Array.isArray(payload?.users) ? payload.users : []);
        } catch (e: any) {
            if (isStaleDeploymentError(e)) {
                triggerDeploymentRecoveryReload();
                return;
            }
            console.error("loadUsers error:", e);
            setUsersError(e?.message || "Failed to load user directory. Please retry.");
        } finally {
            clearTimeout(safetyUnlock);
            setLoading(false);
        }
    };

    const loadLibraries = async () => {
        setLoadingLibraries(true);
        try {
            const res = await fetchJsonWithTimeout<{ success?: boolean; servers?: any[] }>("/api/admin/plex-libraries", {}, 20000);
            if (res && res.success && res.servers) {
                setServerLibraries(res.servers);
            }
        } catch (e) {
            if (isStaleDeploymentError(e)) triggerDeploymentRecoveryReload();
            console.error("loadLibraries error:", e);
        } finally {
            setLoadingLibraries(false);
        }
    };

    const loadReferrals = async () => {
        setLoadingReferrals(true);
        try {
            const res = await withTimeout(getReferralStats(), 12000, "Referral stats");
            if (res && res.success && res.stats) {
                setReferralStats(res.stats);
            }
        } catch (e) {
            if (isStaleDeploymentError(e)) triggerDeploymentRecoveryReload();
            console.error("loadReferrals error:", e);
        } finally {
            setLoadingReferrals(false);
        }
    };

    const handleOpenCreditReferralModal = (targetUser?: any, asReferred = false) => {
        setCreditSuccessMsg("");
        setCreditErrMsg("");
        setCreditExtendExpiry(false);
        setCreditBonusMonths(0);
        setCreditAdminNotes("");

        if (targetUser && asReferred) {
            setCreditReferredId(targetUser.id);
            setCreditReferrerId(targetUser.referredByUserId || "");
        } else if (targetUser) {
            setCreditReferrerId(targetUser.id);
            setCreditReferredId("");
        } else {
            setCreditReferrerId("");
            setCreditReferredId("");
        }
        setShowCreditReferralModal(true);
    };

    const handleSubmitCreditReferral = async () => {
        if (!creditReferrerId || !creditReferredId) {
            setCreditErrMsg("Please select both the referring member and the friend who joined.");
            return;
        }
        if (creditReferrerId === creditReferredId) {
            setCreditErrMsg("A user cannot be credited for referring themselves.");
            return;
        }

        setSubmittingCredit(true);
        setCreditErrMsg("");
        setCreditSuccessMsg("");

        try {
            const res = await creditUserReferralAction({
                referrerUserId: creditReferrerId,
                referredUserId: creditReferredId,
                extendSubscriptionExpiry: creditExtendExpiry,
                bonusMonths: creditBonusMonths,
                adminNotes: creditAdminNotes
            });

            if (res.success) {
                setCreditSuccessMsg(res.message || "Referral credit successfully applied!");
                await loadUsers();
                await loadReferrals();
                setTimeout(() => {
                    setShowCreditReferralModal(false);
                }, 1800);
            } else {
                setCreditErrMsg(res.error || "Failed to credit referral.");
            }
        } catch (e: any) {
            setCreditErrMsg(e.message || "Error processing referral credit.");
        } finally {
            setSubmittingCredit(false);
        }
    };

    const handleUnlinkReferral = async (referredUserId: string) => {
        if (!confirm("Are you sure you want to unlink this referral attribution?")) return;
        try {
            const res = await unlinkUserReferralAction(referredUserId);
            if (res.success) {
                await loadUsers();
                await loadReferrals();
            } else {
                console.error("Failed to unlink referral:", res.error);
            }
        } catch (e: any) {
            console.error("Failed to unlink referral:", e.message);
        }
    };

    const handleSendRenewalReminder = async (userId: string) => {
        setSendingReminderUserId(userId);
        setReminderSuccessMsg("");
        setReminderErrMsg("");
        try {
            const res = await sendSubscriptionRenewalReminderAction(userId);
            if (res.success) {
                setReminderSuccessMsg(res.message || "Renewal reminder dispatched!");
                setTimeout(() => setReminderSuccessMsg(""), 5000);
            } else {
                setReminderErrMsg(res.error || "Failed to send reminder.");
                setTimeout(() => setReminderErrMsg(""), 5000);
            }
        } catch (e: any) {
            setReminderErrMsg(e.message || "Failed to send reminder.");
            setTimeout(() => setReminderErrMsg(""), 5000);
        } finally {
            setSendingReminderUserId(null);
        }
    };

    const handleUpdateCadence = async (userId: string, cadence: "YEARLY" | "MONTHLY") => {
        try {
            const res = await updateUserSubscriptionCadenceAction(userId, cadence);
            if (res.success) {
                if (subModalUser && subModalUser.id === userId) {
                    setSubModalUser((prev: any) => prev ? { ...prev, subscriptionCadence: cadence } : null);
                }
                setUsers((prev: any[]) => prev.map(u => u.id === userId ? { ...u, subscriptionCadence: cadence } : u));
                setSubSuccessMsg(`Updated plan cadence to ${cadence === "YEARLY" ? "Annual" : "Monthly"}`);
                setTimeout(() => setSubSuccessMsg(""), 3000);
            } else {
                setSubErrMsg(res.error || "Failed to update subscription cadence.");
            }
        } catch (e: any) {
            setSubErrMsg(e.message || "Failed to update cadence.");
        }
    };

    const [togglingAddonUserId, setTogglingAddonUserId] = useState<string | null>(null);
    const handleToggleUserAddon = async (userId: string, addonId: string, enabled: boolean) => {
        setTogglingAddonUserId(`${userId}:${addonId}`);
        setSubErrMsg("");
        try {
            const res = await toggleUserAddonAdminAction(userId, addonId, enabled);
            if (res.success && res.enabledAddons) {
                const updatedAddonsJson = JSON.stringify(res.enabledAddons);
                setUsers((prev: any[]) => prev.map(u => u.id === userId ? { ...u, enabledAddons: updatedAddonsJson } : u));
                if (subModalUser && subModalUser.id === userId) {
                    setSubModalUser((prev: any) => prev ? { ...prev, enabledAddons: updatedAddonsJson } : null);
                }
                setSubSuccessMsg(res.message || "Updated add-on!");
                setTimeout(() => setSubSuccessMsg(""), 3000);
            } else {
                setSubErrMsg(res.error || "Failed to toggle add-on.");
            }
        } catch (e: any) {
            setSubErrMsg(e.message || "Failed to toggle add-on.");
        } finally {
            setTogglingAddonUserId(null);
        }
    };

    const loadPaymentSettings = async () => {
        try {
            const res = await getPaymentAndTrialSettings();
            if (res && res.success && res.settings) {
                setPaymentSettings(res.settings);
                const loadedKeys = res.settings.defaultPlexLibraries
                    ? res.settings.defaultPlexLibraries
                        .split(",")
                        .map((s: string) => s.trim())
                        .filter(Boolean)
                    : [];
                setDefaultSelectedKeys(loadedKeys);

                const loadedTrialKeys = res.settings.defaultTrialPlexLibraries
                    ? res.settings.defaultTrialPlexLibraries
                        .split(",")
                        .map((s: string) => s.trim())
                        .filter(Boolean)
                    : [];
                setDefaultTrialSelectedKeys(loadedTrialKeys);

                const loadedKidsKeys = res.settings.defaultKidsPlexLibraries
                    ? res.settings.defaultKidsPlexLibraries
                        .split(",")
                        .map((s: string) => s.trim())
                        .filter(Boolean)
                    : [];
                setDefaultKidsSelectedKeys(loadedKidsKeys);

                initialPaymentSettingsRef.current = {
                    paymentSettings: { ...res.settings },
                    defaultSelectedKeys: loadedKeys,
                    defaultTrialSelectedKeys: loadedTrialKeys,
                    defaultKidsSelectedKeys: loadedKidsKeys
                };
            }

            const addonRes = await getAvailableAddonsAction();
            if (addonRes && addonRes.success && addonRes.catalog) {
                setAdminAddonsCatalog(addonRes.catalog);
            }
        } catch (e) {
            console.error("loadPaymentSettings error:", e);
        }
    };

    const loadAccessBootstrap = async () => {
        try {
            const payload = await fetchJsonWithTimeout<{
                referrals?: any;
                paymentSettings?: any;
                addons?: any;
                approvalCounts?: { success?: boolean; pendingCount: number; totalCount: number };
            }>("/api/admin/access-bootstrap", {}, 15000);

            if (payload?.referrals?.success && payload.referrals.stats) {
                setReferralStats(payload.referrals.stats);
            }

            const pRes = payload?.paymentSettings;
            if (pRes && pRes.success && pRes.settings) {
                setPaymentSettings(pRes.settings);
                const loadedKeys = pRes.settings.defaultPlexLibraries
                    ? pRes.settings.defaultPlexLibraries.split(",").map((s: string) => s.trim()).filter(Boolean)
                    : [];
                setDefaultSelectedKeys(loadedKeys);

                const loadedTrialKeys = pRes.settings.defaultTrialPlexLibraries
                    ? pRes.settings.defaultTrialPlexLibraries.split(",").map((s: string) => s.trim()).filter(Boolean)
                    : [];
                setDefaultTrialSelectedKeys(loadedTrialKeys);

                const loadedKidsKeys = pRes.settings.defaultKidsPlexLibraries
                    ? pRes.settings.defaultKidsPlexLibraries.split(",").map((s: string) => s.trim()).filter(Boolean)
                    : [];
                setDefaultKidsSelectedKeys(loadedKidsKeys);

                initialPaymentSettingsRef.current = {
                    paymentSettings: { ...pRes.settings },
                    defaultSelectedKeys: loadedKeys,
                    defaultTrialSelectedKeys: loadedTrialKeys,
                    defaultKidsSelectedKeys: loadedKidsKeys
                };
            }

            if (payload?.addons?.success && payload.addons.catalog) {
                setAdminAddonsCatalog(payload.addons.catalog);
            }
            if (payload?.approvalCounts?.success) {
                const counts = payload.approvalCounts;
                setApprovalCounts(prev => ({ ...prev, pendingCount: counts.pendingCount, totalCount: counts.totalCount }));
            }
        } catch (e) {
            if (isStaleDeploymentError(e)) {
                triggerDeploymentRecoveryReload();
                return;
            }
            console.error("loadAccessBootstrap error:", e);
        }
    };

    useEffect(() => {
        loadUsers();
        loadAccessBootstrap();
        loadLibraries();

        if (typeof window !== "undefined") {
            const params = new URLSearchParams(window.location.search);
            const search = params.get("search");
            if (search) setSearchQuery(search);
            const requestedTab = params.get("subtab") || params.get("subTab") || params.get("tab") || (window.location.hash === "#trial-safe-pool" ? "onboarding" : null);
            const validTabs = ["users", "referrals", "onboarding", "scraper", "approvals", "sent-emails", "cloudflare"];
            if (requestedTab && validTabs.includes(requestedTab)) {
                setActiveTab(requestedTab);
                onTabChange?.(requestedTab);
                if (window.location.hash) {
                    setTimeout(() => {
                        const target = document.querySelector(window.location.hash);
                        if (target) {
                            target.scrollIntoView({ behavior: "smooth", block: "start" });
                        }
                    }, 350);
                }
            }
        }

        const handleHashChange = () => {
            if (typeof window !== "undefined" && window.location.hash === "#trial-safe-pool") {
                setActiveTab("onboarding");
                onTabChange?.("onboarding");
                setTimeout(() => {
                    const target = document.getElementById("trial-safe-pool");
                    if (target) {
                        target.scrollIntoView({ behavior: "smooth", block: "start" });
                    }
                }, 200);
            }
        };
        window.addEventListener("hashchange", handleHashChange);
        return () => {
            window.removeEventListener("hashchange", handleHashChange);
        };
    }, []);

    useEffect(() => {
        if (initialTab && initialTab !== activeTab) {
            setActiveTab(initialTab);
        }
    }, [initialTab]);

    useEffect(() => {
        if (activeTab === "approvals") {
            loadApprovals(true);
        }
    }, [activeTab, approvalFilterStatus, approvalFilterType]);

    const [revokingUserId, setRevokingUserId] = useState<string | null>(null);

    const handleCreate = async (e: React.FormEvent) => {
        e.preventDefault();
        const formData = new FormData(e.target as HTMLFormElement);
        await createAppUser(formData);
        (e.target as HTMLFormElement).reset();
        loadUsers();
    };

    const handleSyncPlex = async () => {
        setSyncingPlex(true);
        setSyncMessage("");
        const res = await syncPlexFriendsAction();
        setSyncingPlex(false);
        if (res.success) {
            let msg = `Synced ${res.totalFriends} Plex friends (${res.addedCount} added, ${res.updatedCount} updated).`;
            if (res.securityLeaksRemediatedCount && res.securityLeaksRemediatedCount > 0) {
                msg += ` 🚨 Automatically revoked unauthorized Plex access for ${res.securityLeaksRemediatedCount} inactive users (${(res.securityAlertUsers || []).join(", ")}).`;
            }
            setSyncMessage(msg);
            loadUsers();
            loadLibraries();
        } else {
            setSyncMessage(res.error || "Failed to sync Plex friends.");
        }
    };

    const handleForceRevoke = async (userId: string, username: string) => {
        if (!confirm(`Are you sure you want to immediately revoke all Plex library access and terminate active playback sessions for ${username}?`)) {
            return;
        }
        setRevokingUserId(userId);
        try {
            const res = await forceRevokePlexAccessAction(userId);
            if (res.success) {
                await loadUsers();
                await loadLibraries();
            } else {
                setSyncMessage(res.error || "Failed to revoke Plex access.");
            }
        } catch (e: any) {
            setSyncMessage(e.message || "An error occurred.");
        } finally {
            setRevokingUserId(null);
        }
    };

    const handleRestoreAllPlexAccess = async () => {
        setRestoringAccess(true);
        setRestoreStatusMsg("");
        const res = await restoreAllUsersPlexAccessAction();
        setRestoringAccess(false);
        if (res.success) {
            setRestoreStatusMsg(res.message || `Restored Plex libraries for ${res.restoredCount} users.`);
            loadUsers();
            loadLibraries();
        } else {
            setRestoreStatusMsg(res.error || "Failed to restore Plex libraries.");
        }
    };

    const handleChangePassword = async (e: React.FormEvent) => {
        e.preventDefault();
        setPassLoading(true);
        setPassMsg("");
        setPassErr("");

        const formData = new FormData();
        formData.append("currentPassword", passCurrent);
        formData.append("newPassword", passNew);

        const res = await changeUserPassword(formData);
        setPassLoading(false);

        if (res?.error) {
            setPassErr(res.error);
        } else if (res?.success) {
            setPassMsg(res.message || "Password updated!");
            setPassCurrent("");
            setPassNew("");
        }
    };

    const handleApprove = async (id: string) => {
        await approveAppUser(id);
        loadUsers();
    };

    const handleReject = async (id: string) => {
        await rejectAppUser(id);
        loadUsers();
    };

    const handleDelete = async (id: string) => {
        if (confirm("Delete this user? They will lose access immediately.")) {
            await deleteAppUser(id);
            loadUsers();
            loadReferrals();
        }
    };

    const handleRoleChange = async (userId: string, newRole: string) => {
        setUsers((prev: any[]) => prev.map(u => u.id === userId ? { ...u, role: newRole } : u));
        await updateAppUserRole(userId, newRole);
        loadUsers();
    };

    const handleMembershipTierChange = async (userId: string, newTier: string) => {
        setUsers((prev: any[]) => prev.map(u => u.id === userId ? { ...u, membershipTier: newTier } : u));
        await updateUserMembershipTierAction(userId, newTier);
        loadUsers();
    };

    const handleSaveUserEmail = async (userId: string) => {
        await updateAppUserEmail(userId, userEmailInput);
        setEditingEmailUserId(null);
        setUserEmailInput("");
        loadUsers();
    };

    const handleSaveKindleEmail = async (userId: string) => {
        await updateAppUserKindleEmail(userId, kindleEmailInput);
        setEditingKindleUserId(null);
        setKindleEmailInput("");
        loadUsers();
    };

    const handleSaveName = async (userId: string) => {
        await updateAppUserName(userId, nameInput);
        setEditingNameUserId(null);
        setNameInput("");
        loadUsers();
    };

    const handleImpersonateUser = async (targetUserId: string, username: string) => {
        if (!confirm(`Switch to viewing the site as "${username}"?\n\nYou will experience the site exactly as this user sees it (their personal shelves, hub stats, active streams, and user role restrictions).\n\nA sticky banner at the top of the screen will let you return to your Admin account anytime.`)) {
            return;
        }
        setImpersonatingUserId(targetUserId);
        try {
            const res = await impersonateUserAction(targetUserId);
            if (res?.error) {
                setSyncMessage("Unable to switch user: " + res.error);
                setImpersonatingUserId(null);
                return;
            }
            window.location.assign("/");
        } catch (err: any) {
            console.error("Impersonate error:", err);
            setSyncMessage("Failed to switch user. Please try again.");
            setImpersonatingUserId(null);
        }
    };

    const handleAdminResetPassword = async (e: React.FormEvent) => {
        e.preventDefault();
        if (!resetModalUserId) return;
        setAdminResetLoading(true);
        setAdminResetMsg("");
        setAdminResetErr("");

        const res = await adminResetUserPassword(resetModalUserId, adminNewPass);
        setAdminResetLoading(false);
        if (res.success) {
            setAdminResetMsg("User password successfully updated!");
            setAdminNewPass("");
            setTimeout(() => {
                setResetModalUserId(null);
                setAdminResetMsg("");
            }, 1500);
        } else {
            setAdminResetErr(res.error || "Failed to reset password.");
        }
    };

    const handleApproveAllPending = async () => {
        if (confirm("Approve all pending user account requests?")) {
            const res = await approveAllPendingAppUsers();
            if (res.success) {
                loadUsers();
            }
        }
    };

    const getActivationTypeLabel = (type?: string, customDateOrDays?: string | number) => {
        switch (type) {
            case "CUSTOM_TRIAL": 
                return `${customDateOrDays || 'X'}-Day Free Trial`;
            case "TRIAL": 
                return `${customDateOrDays || paymentSettings.defaultTrialDays || 14}-Day Free Trial`;
            case "7_DAYS_TRIAL": return "7-Day Free Trial";
            case "14_DAYS_TRIAL": return "14-Day Free Trial";
            case "30_DAYS": return "30-Day Subscription";
            case "REST_OF_YEAR": return `Rest of ${new Date().getFullYear()}`;
            case "1_YEAR": return "1-Year Subscription";
            case "PERMANENT":
            case "APPROVED": return "Full Activation";
            case "CUSTOM": return customDateOrDays ? `${customDateOrDays}-Day Access` : "Custom Access";
            default: return "Activation";
        }
    };

    // Open Manage Libraries Modal for a user
    const handleOpenLibrariesModal = async (
        user: any,
        activatingTrialType?: "TRIAL" | "CUSTOM_TRIAL" | "7_DAYS_TRIAL" | "14_DAYS_TRIAL" | "REST_OF_YEAR" | "30_DAYS" | "1_YEAR" | "PERMANENT" | "CUSTOM",
        activatingCustomDateOrDays?: string | number
    ) => {
        setLibModalUser(user);
        if (activatingTrialType) {
            setPendingTrialActivation({ user, type: activatingTrialType, customDateOrDays: activatingCustomDateOrDays });
        } else {
            setPendingTrialActivation(null);
        }
        setLibSuccessMsg("");
        setLibErrMsg("");
        setLoadingUserLibs(true);

        let currentServers = serverLibraries;
        if (currentServers.length === 0) {
            try {
                const libRes = await fetchPlexServerLibraries();
                if (libRes?.success && libRes.servers && libRes.servers.length > 0) {
                    setServerLibraries(libRes.servers);
                    currentServers = libRes.servers;
                }
            } catch (err) {}
        }

        const normalizeKeyList = (keys: string[]) => {
            return keys.map(k => {
                if (k.includes(":")) return k;
                const matchedServer = currentServers.find(s => (s.sections || []).some((sec: any) => String(sec.id) === k || (sec.key && String(sec.key) === k)));
                if (matchedServer) {
                    return `${matchedServer.serverId}:${k}`;
                }
                if (currentServers.length > 0) {
                    return `${currentServers[0].serverId}:${k}`;
                }
                return k;
            });
        };

        // Pre-fill initial keys from user record, onboarding default, or all libraries if activating
        let initialKeys: string[] = [];
        if (activatingTrialType) {
            if (user.accountType === "KID" && (paymentSettings.defaultKidsPlexLibraries || defaultKidsSelectedKeys.length > 0)) {
                const kKeys = paymentSettings.defaultKidsPlexLibraries ? paymentSettings.defaultKidsPlexLibraries.split(",").map((s: string) => s.trim()).filter(Boolean) : defaultKidsSelectedKeys;
                initialKeys = normalizeKeyList(kKeys);
            } else if (activatingTrialType.includes("TRIAL") && (paymentSettings.defaultTrialPlexLibraries || defaultTrialSelectedKeys.length > 0)) {
                const tKeys = paymentSettings.defaultTrialPlexLibraries ? paymentSettings.defaultTrialPlexLibraries.split(",").map((s: string) => s.trim()).filter(Boolean) : defaultTrialSelectedKeys;
                initialKeys = normalizeKeyList(tKeys);
            } else if (paymentSettings.defaultPlexLibraries) {
                initialKeys = normalizeKeyList(paymentSettings.defaultPlexLibraries
                    .split(",")
                    .map((s: string) => s.trim())
                    .filter(Boolean));
            } else if (defaultSelectedKeys.length > 0) {
                initialKeys = normalizeKeyList(defaultSelectedKeys);
            } else {
                initialKeys = currentServers.flatMap(srv => (srv.sections || []).map((sec: any) => `${srv.serverId}:${sec.id}`));
            }

            if (activatingTrialType.includes("TRIAL")) {
                initialKeys = initialKeys.filter(k => {
                    for (const srv of currentServers) {
                        const sName = (srv.serverName || "").toLowerCase();
                        if (sName.includes("kid") || sName.includes("backup")) {
                            if (k.startsWith(`${srv.serverId}:`)) return false;
                        }
                        for (const sec of (srv.sections || [])) {
                            const secTitle = (sec.title || "").toLowerCase();
                            if (secTitle.includes("kid") && (k === `${srv.serverId}:${sec.id}` || k === String(sec.id))) {
                                return false;
                            }
                        }
                    }
                    return true;
                });
            }
        } else {
            // Normal "Manage Libraries" click: load what is currently in SQLite (or [] if inactive/empty)
            const isInactive = user.status === "SUSPENDED" || user.status === "EXPIRED" || user.status === "REJECTED" || user.status === "PENDING";
            if (user.plexLibrarySectionIds && !isInactive) {
                initialKeys = normalizeKeyList(user.plexLibrarySectionIds
                    .split(",")
                    .map((s: string) => s.trim())
                    .filter(Boolean));
            } else {
                initialKeys = [];
            }
        }
        setUserSelectedKeys(initialKeys);

        // Fetch live shared library sections directly from Plex
        try {
            const res = await fetchUserPlexLibrariesAction(user.id);
            if (res.success && Array.isArray(res.selectedKeys)) {
                if (!activatingTrialType) {
                    // Accurately reflect live Plex state (empty array if 0 shares)
                    setUserSelectedKeys(normalizeKeyList(res.selectedKeys));
                }
            }
        } catch (e) {
            console.warn("Could not query Plex for user libraries:", e);
        } finally {
            setLoadingUserLibs(false);
        }
    };

    const isSectionSelected = (serverId: string, sectionId: number | string, sectionKey?: number | string) => {
        const fullKey = `${serverId}:${sectionId}`;
        const rawKey = String(sectionId);
        const altFullKey = sectionKey !== undefined && sectionKey !== null ? `${serverId}:${sectionKey}` : null;
        const altRawKey = sectionKey !== undefined && sectionKey !== null ? String(sectionKey) : null;

        if (userSelectedKeys.includes(fullKey)) return true;
        if (altFullKey && userSelectedKeys.includes(altFullKey)) return true;
        if (userSelectedKeys.includes(rawKey)) {
            const matches = serverLibraries.filter(s => (s.sections || []).some((sec: any) => String(sec.id) === rawKey || (sec.key && String(sec.key) === rawKey)));
            if (matches.length === 1 && matches[0].serverId === serverId) return true;
            if (matches.length > 1 && serverLibraries[0]?.serverId === serverId) return true;
        }
        if (altRawKey && userSelectedKeys.includes(altRawKey)) {
            const matches = serverLibraries.filter(s => (s.sections || []).some((sec: any) => (sec.key && String(sec.key) === altRawKey) || String(sec.id) === altRawKey));
            if (matches.length === 1 && matches[0].serverId === serverId) return true;
            if (matches.length > 1 && serverLibraries[0]?.serverId === serverId) return true;
        }
        return false;
    };

    const handleToggleUserSection = (serverId: string, sectionId: number | string, sectionKey?: number | string) => {
        const fullKey = `${serverId}:${sectionId}`;
        const rawKey = String(sectionId);
        const altFullKey = sectionKey !== undefined && sectionKey !== null ? `${serverId}:${sectionKey}` : null;
        const altRawKey = sectionKey !== undefined && sectionKey !== null ? String(sectionKey) : null;

        setUserSelectedKeys(prev => {
            const isCurrentlySelected = isSectionSelected(serverId, sectionId, sectionKey);
            if (isCurrentlySelected) {
                return prev.filter(k => k !== fullKey && k !== rawKey && (!altFullKey || k !== altFullKey) && (!altRawKey || k !== altRawKey));
            } else {
                return [...prev.filter(k => k !== rawKey && (!altRawKey || k !== altRawKey)), fullKey];
            }
        });
    };

    const handleToggleAllServerSections = (serverId: string, selectAll: boolean) => {
        const server = serverLibraries.find(s => s.serverId === serverId);
        if (!server) return;
        const serverKeys = (server.sections || []).map((sec: any) => `${serverId}:${sec.id}`);
        const serverRawIds = new Set((server.sections || []).flatMap((sec: any) => [
            String(sec.id),
            sec.key ? String(sec.key) : null,
            `${serverId}:${sec.id}`,
            sec.key ? `${serverId}:${sec.key}` : null
        ].filter(Boolean)));
        
        setUserSelectedKeys(prev => {
            const otherServerKeys = prev.filter(k => !k.startsWith(`${serverId}:`) && !serverRawIds.has(k));
            return selectAll ? [...otherServerKeys, ...serverKeys] : otherServerKeys;
        });
    };

    const handleSelectAllSections = () => {
        setUserSelectedKeys(allUniqueKeys);
    };

    const handleDeselectAllSections = () => {
        setUserSelectedKeys([]);
    };

    const isDefaultSelected = (serverId: string, sectionId: number | string, sectionKey?: number | string) => {
        const fullKey = `${serverId}:${sectionId}`;
        const rawKey = String(sectionId);
        const altFullKey = sectionKey !== undefined && sectionKey !== null ? `${serverId}:${sectionKey}` : null;
        const altRawKey = sectionKey !== undefined && sectionKey !== null ? String(sectionKey) : null;

        if (defaultSelectedKeys.includes(fullKey)) return true;
        if (altFullKey && defaultSelectedKeys.includes(altFullKey)) return true;
        if (defaultSelectedKeys.includes(rawKey)) {
            const matches = serverLibraries.filter(s => (s.sections || []).some((sec: any) => String(sec.id) === rawKey || (sec.key && String(sec.key) === rawKey)));
            if (matches.length === 1 && matches[0].serverId === serverId) return true;
            if (matches.length > 1 && serverLibraries[0]?.serverId === serverId) return true;
        }
        if (altRawKey && defaultSelectedKeys.includes(altRawKey)) {
            const matches = serverLibraries.filter(s => (s.sections || []).some((sec: any) => (sec.key && String(sec.key) === altRawKey) || String(sec.id) === altRawKey));
            if (matches.length === 1 && matches[0].serverId === serverId) return true;
            if (matches.length > 1 && serverLibraries[0]?.serverId === serverId) return true;
        }
        return false;
    };

    const handleToggleDefaultSection = (serverId: string, sectionId: number | string, sectionKey?: number | string) => {
        const fullKey = `${serverId}:${sectionId}`;
        const rawKey = String(sectionId);
        const altFullKey = sectionKey !== undefined && sectionKey !== null ? `${serverId}:${sectionKey}` : null;
        const altRawKey = sectionKey !== undefined && sectionKey !== null ? String(sectionKey) : null;

        setDefaultSelectedKeys(prev => {
            const isCurrentlySelected = isDefaultSelected(serverId, sectionId, sectionKey);
            if (isCurrentlySelected) {
                return prev.filter(k => k !== fullKey && k !== rawKey && (!altFullKey || k !== altFullKey) && (!altRawKey || k !== altRawKey));
            } else {
                return [...prev.filter(k => k !== rawKey && (!altRawKey || k !== altRawKey)), fullKey];
            }
        });
    };

    const isTrialDefaultSelected = (serverId: string, sectionId: number | string, sectionKey?: number | string) => {
        const fullKey = `${serverId}:${sectionId}`;
        const rawKey = String(sectionId);
        const altFullKey = sectionKey !== undefined && sectionKey !== null ? `${serverId}:${sectionKey}` : null;
        const altRawKey = sectionKey !== undefined && sectionKey !== null ? String(sectionKey) : null;

        if (defaultTrialSelectedKeys.includes(fullKey)) return true;
        if (altFullKey && defaultTrialSelectedKeys.includes(altFullKey)) return true;
        if (defaultTrialSelectedKeys.includes(rawKey)) {
            const matches = serverLibraries.filter(s => (s.sections || []).some((sec: any) => String(sec.id) === rawKey || (sec.key && String(sec.key) === rawKey)));
            if (matches.length === 1 && matches[0].serverId === serverId) return true;
            if (matches.length > 1 && serverLibraries[0]?.serverId === serverId) return true;
        }
        if (altRawKey && defaultTrialSelectedKeys.includes(altRawKey)) {
            const matches = serverLibraries.filter(s => (s.sections || []).some((sec: any) => (sec.key && String(sec.key) === altRawKey) || String(sec.id) === altRawKey));
            if (matches.length === 1 && matches[0].serverId === serverId) return true;
            if (matches.length > 1 && serverLibraries[0]?.serverId === serverId) return true;
        }
        return false;
    };

    const handleToggleTrialDefaultSection = (serverId: string, sectionId: number | string, sectionKey?: number | string) => {
        const fullKey = `${serverId}:${sectionId}`;
        const rawKey = String(sectionId);
        const altFullKey = sectionKey !== undefined && sectionKey !== null ? `${serverId}:${sectionKey}` : null;
        const altRawKey = sectionKey !== undefined && sectionKey !== null ? String(sectionKey) : null;

        setDefaultTrialSelectedKeys(prev => {
            const isCurrentlySelected = isTrialDefaultSelected(serverId, sectionId, sectionKey);
            if (isCurrentlySelected) {
                return prev.filter(k => k !== fullKey && k !== rawKey && (!altFullKey || k !== altFullKey) && (!altRawKey || k !== altRawKey));
            } else {
                return [...prev.filter(k => k !== rawKey && (!altRawKey || k !== altRawKey)), fullKey];
            }
        });
    };

    const isKidsDefaultSelected = (serverId: string, sectionId: number | string, sectionKey?: number | string) => {
        const fullKey = `${serverId}:${sectionId}`;
        const rawKey = String(sectionId);
        const altFullKey = sectionKey !== undefined && sectionKey !== null ? `${serverId}:${sectionKey}` : null;
        const altRawKey = sectionKey !== undefined && sectionKey !== null ? String(sectionKey) : null;

        if (defaultKidsSelectedKeys.includes(fullKey)) return true;
        if (altFullKey && defaultKidsSelectedKeys.includes(altFullKey)) return true;
        if (defaultKidsSelectedKeys.includes(rawKey)) {
            const matches = serverLibraries.filter(s => (s.sections || []).some((sec: any) => String(sec.id) === rawKey || (sec.key && String(sec.key) === rawKey)));
            if (matches.length === 1 && matches[0].serverId === serverId) return true;
            if (matches.length > 1 && serverLibraries[0]?.serverId === serverId) return true;
        }
        if (altRawKey && defaultKidsSelectedKeys.includes(altRawKey)) {
            const matches = serverLibraries.filter(s => (s.sections || []).some((sec: any) => (sec.key && String(sec.key) === altRawKey) || String(sec.id) === altRawKey));
            if (matches.length === 1 && matches[0].serverId === serverId) return true;
            if (matches.length > 1 && serverLibraries[0]?.serverId === serverId) return true;
        }
        return false;
    };

    const handleToggleKidsDefaultSection = (serverId: string, sectionId: number | string, sectionKey?: number | string) => {
        const fullKey = `${serverId}:${sectionId}`;
        const rawKey = String(sectionId);
        const altFullKey = sectionKey !== undefined && sectionKey !== null ? `${serverId}:${sectionKey}` : null;
        const altRawKey = sectionKey !== undefined && sectionKey !== null ? String(sectionKey) : null;

        setDefaultKidsSelectedKeys(prev => {
            const isCurrentlySelected = isKidsDefaultSelected(serverId, sectionId, sectionKey);
            if (isCurrentlySelected) {
                return prev.filter(k => k !== fullKey && k !== rawKey && (!altFullKey || k !== altFullKey) && (!altRawKey || k !== altRawKey));
            } else {
                return [...prev.filter(k => k !== rawKey && (!altRawKey || k !== altRawKey)), fullKey];
            }
        });
    };

    const handleToggleAdminAddonAvailability = async (addonId: string, isAvailable: boolean) => {
        setTogglingAdminAddonId(addonId);
        try {
            const res = await toggleAdminAddonAvailabilityAction(addonId, isAvailable);
            if (res.success && res.catalog) {
                setAdminAddonsCatalog(res.catalog);
            }
        } catch (err) {
            console.error("Failed to toggle addon availability:", err);
        } finally {
            setTogglingAdminAddonId(null);
        }
    };

    const handleSaveUserLibraries = async () => {
        if (!libModalUser) return;

        // Normalize keys before saving
        const normalizedKeys = userSelectedKeys.map(k => {
            if (k.includes(":")) return k;
            const matchedServer = serverLibraries.find(s => (s.sections || []).some((sec: any) => String(sec.id) === k || (sec.key && String(sec.key) === k)));
            if (matchedServer) return `${matchedServer.serverId}:${k}`;
            if (serverLibraries.length > 0) return `${serverLibraries[0].serverId}:${k}`;
            return k;
        });

        // If this was triggered from a trial/subscription activation with 0 libraries:
        if (pendingTrialActivation) {
            await executeSaveUserLibraries(normalizedKeys, pendingTrialActivation.type, pendingTrialActivation.customDateOrDays);
            return;
        }

        // If user is currently suspended or expired and at least 1 library is selected:
        // prompt the admin with activation options before saving and granting access.
        if ((libModalUser.status === "SUSPENDED" || libModalUser.status === "EXPIRED") && normalizedKeys.length > 0) {
            setPendingLibSaveKeys(normalizedKeys);
            setSelectedActivationType("APPROVED");
            setShowActivationPrompt(true);
            return;
        }

        await executeSaveUserLibraries(normalizedKeys);
    };

    const executeSaveUserLibraries = async (
        normalizedKeys: string[], 
        activationType?: "APPROVED" | "PERMANENT" | "TRIAL" | "CUSTOM_TRIAL" | "7_DAYS_TRIAL" | "14_DAYS_TRIAL" | "REST_OF_YEAR" | "30_DAYS" | "1_YEAR" | "CUSTOM" | "KEEP_SUSPENDED",
        customDateOrDays?: string | number
    ) => {
        if (!libModalUser) return;
        setSavingUserLibs(true);
        setLibSuccessMsg("");
        setLibErrMsg("");

        const res = await updateUserPlexLibraries(libModalUser.id, normalizedKeys, activationType, customDateOrDays, true);
        setSavingUserLibs(false);
        setShowActivationPrompt(false);
        if (res.success) {
            setLibSuccessMsg(res.message || "Plex libraries updated successfully!");
            loadUsers();
            loadReferrals();
            loadApprovalCounts();
            setTimeout(() => {
                setLibModalUser(null);
                setPendingTrialActivation(null);
                setLibSuccessMsg("");
            }, 1400);
        } else {
            setLibErrMsg(res.error || "Failed to update libraries on Plex.");
        }
    };

    // Handle Trial & Subscription updates
    const handleSetTrialOrSub = async (
        type: "TRIAL" | "CUSTOM_TRIAL" | "7_DAYS_TRIAL" | "14_DAYS_TRIAL" | "REST_OF_YEAR" | "30_DAYS" | "1_YEAR" | "PERMANENT" | "SUSPENDED" | "EXPIRED" | "CUSTOM",
        customDateOrDays?: string | number
    ) => {
        if (!subModalUser) return;

        // If setting a trial or subscription (not suspending/expiring) and user currently has access to 0 libraries:
        // Prompt which libraries to grant access to first!
        if (type !== "SUSPENDED" && type !== "EXPIRED") {
            const userLibs = (subModalUser.plexLibrarySectionIds || "").split(",").map((s: string) => s.trim()).filter(Boolean);
            if (userLibs.length === 0) {
                const targetUser = subModalUser;
                setSubModalUser(null);
                handleOpenLibrariesModal(targetUser, type, customDateOrDays);
                return;
            }
        }

        setSubActionLoading(true);
        setSubSuccessMsg("");
        setSubErrMsg("");

        const res = await setUserTrialOrSubscription(subModalUser.id, type, customDateOrDays);
        setSubActionLoading(false);
        if (res.success) {
            setSubSuccessMsg(res.message || "Access updated successfully!");
            loadUsers();
            loadReferrals();
            setTimeout(() => {
                setSubModalUser(null);
                setSubSuccessMsg("");
            }, 1200);
        } else {
            setSubErrMsg(res.error || "Failed to update status.");
        }
    };

    const handleMarkUserConverted = async () => {
        if (!subModalUser) return;
        setSubActionLoading(true);
        const res = await markUserConverted(subModalUser.id);
        setSubActionLoading(false);
        if (res.success) {
            setSubSuccessMsg("User marked as converted! Referral stats updated.");
            loadUsers();
            loadReferrals();
            setTimeout(() => {
                setSubModalUser(null);
                setSubSuccessMsg("");
            }, 1200);
        } else {
            setSubErrMsg(res.error || "Failed to mark converted.");
        }
    };

    useEffect(() => {
        if (subModalUser) {
            setAdminDiscordInput("");
            setDiscordLinkMsg("");
            setDiscordLinkErr("");
        }
    }, [subModalUser?.id]);

    const handleAdminLinkUserDiscord = async (userId: string) => {
        if (!adminDiscordInput.trim()) return;
        setDiscordLinkLoading(true);
        setDiscordLinkMsg("");
        setDiscordLinkErr("");
        try {
            const res = await adminLinkUserByHandleAction(userId, adminDiscordInput.trim());
            if (res.success) {
                setDiscordLinkMsg(`Linked to @${res.discordUsername || adminDiscordInput.trim()}! Roles synchronized.`);
                setAdminDiscordInput("");
                if (subModalUser && subModalUser.id === userId) {
                    setSubModalUser((prev: any) => prev ? {
                        ...prev,
                        discordId: res.discordId,
                        discordUsername: res.discordUsername
                    } : null);
                }
                loadUsers();
            } else {
                setDiscordLinkErr(res.error || "Failed to link Discord handle.");
            }
        } catch (e: any) {
            setDiscordLinkErr(e.message || "Failed to link Discord handle.");
        } finally {
            setDiscordLinkLoading(false);
        }
    };

    const handleAdminUnlinkUserDiscord = async (userId: string) => {
        setDiscordLinkLoading(true);
        setDiscordLinkMsg("");
        setDiscordLinkErr("");
        try {
            const res = await unlinkUserFromDiscordAction(userId);
            if (res.success) {
                setDiscordLinkMsg("Discord account unlinked successfully.");
                if (subModalUser && subModalUser.id === userId) {
                    setSubModalUser((prev: any) => prev ? {
                        ...prev,
                        discordId: null,
                        discordUsername: null,
                        discordAvatar: null
                    } : null);
                }
                loadUsers();
            } else {
                setDiscordLinkErr(res.error || "Failed to unlink Discord.");
            }
        } catch (e: any) {
            setDiscordLinkErr(e.message || "Failed to unlink Discord.");
        } finally {
            setDiscordLinkLoading(false);
        }
    };

    const handleAdminSyncUserDiscordRole = async (userId: string) => {
        setDiscordLinkLoading(true);
        setDiscordLinkMsg("");
        setDiscordLinkErr("");
        try {
            const res = await syncUserRoleToDiscordAction(userId);
            if (res.success) {
                setDiscordLinkMsg("Discord role successfully synchronized.");
            } else {
                setDiscordLinkErr(res.error || "Failed to sync Discord role.");
            }
        } catch (e: any) {
            setDiscordLinkErr(e.message || "Failed to sync Discord role.");
        } finally {
            setDiscordLinkLoading(false);
        }
    };

    // Bulk User Selection Handlers
    const toggleSelectUser = (userId: string) => {
        setSelectedUserIds(prev => 
            prev.includes(userId) ? prev.filter(id => id !== userId) : [...prev, userId]
        );
    };

    const handleSelectAllFiltered = (filtered: any[]) => {
        const filteredIds = filtered.filter(u => u.role !== "ADMIN").map(u => u.id);
        const allSelected = filteredIds.length > 0 && filteredIds.every(id => selectedUserIds.includes(id));
        if (allSelected) {
            setSelectedUserIds(prev => prev.filter(id => !filteredIds.includes(id)));
        } else {
            setSelectedUserIds(prev => Array.from(new Set([...prev, ...filteredIds])));
        }
    };

    const handleClearSelected = () => {
        setSelectedUserIds([]);
    };

    const handleBulkSetSubscription = async (
        type: "REST_OF_YEAR" | "1_YEAR" | "30_DAYS" | "PERMANENT" | "SUSPENDED" | "EXPIRED" | "CUSTOM" | "7_DAYS_TRIAL" | "14_DAYS_TRIAL",
        customVal?: string | number
    ) => {
        if (selectedUserIds.length === 0) return;
        setBulkUpdating(true);
        setBulkSuccessMsg("");
        setBulkErrMsg("");
        try {
            const res = await bulkSetUsersTrialOrSubscriptionAction(selectedUserIds, type, customVal);
            if (res.success) {
                setBulkSuccessMsg(res.message || `Updated ${res.updatedCount} user(s) successfully!`);
                setSelectedUserIds([]);
                await loadUsers();
                setTimeout(() => setBulkSuccessMsg(""), 6000);
            } else {
                setBulkErrMsg(res.error || "Failed to bulk update users.");
                setTimeout(() => setBulkErrMsg(""), 6000);
            }
        } catch (e: any) {
            setBulkErrMsg(e.message || "Failed to bulk update users.");
            setTimeout(() => setBulkErrMsg(""), 6000);
        } finally {
            setBulkUpdating(false);
        }
    };

    // Save Payment & Onboarding Defaults
    const handleSaveOnboardingDirect = async (): Promise<boolean> => {
        setSavingSettings(true);
        setSettingsSuccessMsg("");
        setSettingsErrMsg("");

        const formData = new FormData();
        formData.append("defaultTrialDays", String(paymentSettings.defaultTrialDays));
        formData.append("defaultPlexLibraries", defaultSelectedKeys.join(","));
        formData.append("defaultTrialPlexLibraries", defaultTrialSelectedKeys.join(","));
        formData.append("defaultKidsPlexLibraries", defaultKidsSelectedKeys.join(","));
        formData.append("paymentPaypal", paymentSettings.paymentPaypal || "");
        formData.append("paymentVenmo", paymentSettings.paymentVenmo || "");
        formData.append("paymentCashApp", paymentSettings.paymentCashApp || "");
        formData.append("paymentZelle", paymentSettings.paymentZelle || "");
        formData.append("paymentInstructions", paymentSettings.paymentInstructions || "");
        formData.append("subscriptionPrice", paymentSettings.subscriptionPrice || "");
        formData.append("yearlyPrice", String(paymentSettings.yearlyPrice));
        formData.append("monthlyPrice", String(paymentSettings.monthlyPrice));
        formData.append("tier2YearlyPrice", String(paymentSettings.tier2YearlyPrice ?? 240));
        formData.append("tier2MonthlyPrice", String(paymentSettings.tier2MonthlyPrice ?? 25));
        formData.append("renewalMonth", String(paymentSettings.renewalMonth));
        formData.append("renewalDay", String(paymentSettings.renewalDay));
        formData.append("billingType", paymentSettings.billingType || "YEARLY_PRORATED");
        formData.append("requireReferralForSignup", String(paymentSettings.requireReferralForSignup ?? false));
        formData.append("discordInviteUrl", paymentSettings.discordInviteUrl || "");
        formData.append("subscriptionGracePeriodDays", String(paymentSettings.subscriptionGracePeriodDays ?? 3));
        formData.append("membershipTiersEnabled", String(paymentSettings.membershipTiersEnabled ?? true));
        formData.append("autoSuspendExpiredAccounts", String(paymentSettings.autoSuspendExpiredAccounts ?? false));
        formData.append("yearlyRenewalReminderDays", paymentSettings.yearlyRenewalReminderDays || "60,30,14,3,1");
        formData.append("monthlyRenewalReminderDays", paymentSettings.monthlyRenewalReminderDays || "7,3,1");

        const res = await savePaymentAndTrialSettings(formData);
        setSavingSettings(false);
        if (res.success) {
            setSettingsSuccessMsg(res.message || "Payment & Trial settings saved successfully!");
            setTimeout(() => setSettingsSuccessMsg(""), 5000);

            const savedSettings = (res as any).settings ? { ...(res as any).settings } : { ...paymentSettings };
            const snapshot = {
                paymentSettings: { ...savedSettings },
                defaultSelectedKeys: [...defaultSelectedKeys],
                defaultTrialSelectedKeys: [...defaultTrialSelectedKeys],
                defaultKidsSelectedKeys: [...defaultKidsSelectedKeys]
            };
            initialPaymentSettingsRef.current = snapshot;
            setPaymentSettings(snapshot.paymentSettings);
            setDefaultSelectedKeys([...snapshot.defaultSelectedKeys]);
            setDefaultTrialSelectedKeys([...snapshot.defaultTrialSelectedKeys]);
            setDefaultKidsSelectedKeys([...snapshot.defaultKidsSelectedKeys]);
            return true;
        } else {
            setSettingsErrMsg(res.error || "Failed to save settings.");
            setTimeout(() => setSettingsErrMsg(""), 5000);
            return false;
        }
    };

    const handleSaveOnboardingSettings = async (e: React.FormEvent) => {
        e.preventDefault();
        await handleSaveOnboardingDirect();
    };

    const handleTabChange = (newTab: string) => {
        if (hasUnsavedChanges && newTab !== activeTab) {
            setCustomPendingNav({
                type: "tab",
                target: newTab,
                onDiscardAndProceed: () => {
                    handleDiscardAll();
                    setActiveTab(newTab);
                    onTabChange?.(newTab);
                    setCustomPendingNav(null);
                },
                onSaveAndProceed: async () => {
                    const ok = await handleSaveOnboardingDirect();
                    if (ok) {
                        setActiveTab(newTab);
                        onTabChange?.(newTab);
                        setCustomPendingNav(null);
                    }
                }
            });
            return;
        }
        setActiveTab(newTab);
        onTabChange?.(newTab);
        if (typeof window !== "undefined" && window.location.pathname.endsWith("/access")) {
            const params = new URLSearchParams(window.location.search);
            params.set("tab", newTab);
            window.history.replaceState(null, "", `${window.location.pathname}?${params.toString()}${window.location.hash}`);
        }
    };

    const pendingUsersCount = users.filter(u => u.status === "PENDING").length;

    // Detect any inactive users who still retain active Plex library access (Security Breach)
    const usersWithSecurityLeaks = users.filter(u => {
        const isInactive = u.status === "SUSPENDED" || u.status === "EXPIRED" || u.status === "REJECTED" || u.status === "PENDING";
        const isAdmin = u.role === "ADMIN";
        if (!isInactive || isAdmin) return false;
        return !!(u.plexLibrarySectionIds && u.plexLibrarySectionIds.trim().length > 0);
    });

    // Filter users
    const filteredUsers = users.filter(u => {
        const matchStatus = 
            filterStatus === "ALL" ? true :
            filterStatus === "PENDING" ? u.status === "PENDING" :
            filterStatus === "APPROVED" ? (u.status === "APPROVED" || !u.status) :
            filterStatus === "TRIAL" ? u.status === "TRIAL" :
            filterStatus === "INACTIVE" ? (u.status === "SUSPENDED" || u.status === "EXPIRED" || u.status === "REJECTED") : true;

        const q = searchQuery.toLowerCase().trim();
        const matchSearch = !q || 
            u.username.toLowerCase().includes(q) || 
            (u.name && u.name.toLowerCase().includes(q)) ||
            (u.email && u.email.toLowerCase().includes(q)) ||
            (u.kindleEmail && u.kindleEmail.toLowerCase().includes(q)) ||
            (u.referredBy?.username && u.referredBy.username.toLowerCase().includes(q)) ||
            u.role.toLowerCase().includes(q);

        return matchStatus && matchSearch;
    });

    // Sort filtered users
    const sortedAndFilteredUsers = [...filteredUsers].sort((a, b) => {
        switch (sortBy) {
            case "last_login":
            case "last_login_desc": {
                const timeA = a.lastLogin ? new Date(a.lastLogin).getTime() : 0;
                const timeB = b.lastLogin ? new Date(b.lastLogin).getTime() : 0;
                if (timeA && !timeB) return -1;
                if (!timeA && timeB) return 1;
                if (!timeA && !timeB) return (a.username || "").localeCompare(b.username || "");
                return timeB - timeA;
            }
            case "last_login_asc": {
                const timeA = a.lastLogin ? new Date(a.lastLogin).getTime() : 0;
                const timeB = b.lastLogin ? new Date(b.lastLogin).getTime() : 0;
                if (!timeA && timeB) return -1;
                if (timeA && !timeB) return 1;
                if (!timeA && !timeB) return (a.username || "").localeCompare(b.username || "");
                return timeA - timeB;
            }
            case "username":
            case "username_asc": {
                return (a.username || "").localeCompare(b.username || "", undefined, { sensitivity: "base" });
            }
            case "username_desc": {
                return (b.username || "").localeCompare(a.username || "", undefined, { sensitivity: "base" });
            }
            case "last_joined":
            case "joined":
            case "joined_desc": {
                const timeA = a.createdAt ? new Date(a.createdAt).getTime() : 0;
                const timeB = b.createdAt ? new Date(b.createdAt).getTime() : 0;
                return timeB - timeA;
            }
            case "joined_asc": {
                const timeA = a.createdAt ? new Date(a.createdAt).getTime() : 0;
                const timeB = b.createdAt ? new Date(b.createdAt).getTime() : 0;
                return timeA - timeB;
            }
            case "name":
            case "name_asc": {
                const nameA = (a.name || a.username || "").trim();
                const nameB = (b.name || b.username || "").trim();
                return nameA.localeCompare(nameB, undefined, { sensitivity: "base" });
            }
            case "expiration":
            case "expiration_asc": {
                const expA = a.subscriptionEndsAt || a.trialEndsAt;
                const expB = b.subscriptionEndsAt || b.trialEndsAt;
                const timeA = expA ? new Date(expA).getTime() : Infinity;
                const timeB = expB ? new Date(expB).getTime() : Infinity;
                if (timeA === Infinity && timeB === Infinity) return (a.username || "").localeCompare(b.username || "");
                return timeA - timeB;
            }
            case "expiration_desc": {
                const expA = a.subscriptionEndsAt || a.trialEndsAt;
                const expB = b.subscriptionEndsAt || b.trialEndsAt;
                const timeA = expA ? new Date(expA).getTime() : 0;
                const timeB = expB ? new Date(expB).getTime() : 0;
                return timeB - timeA;
            }
            case "status":
            case "status_asc": {
                const statusOrder: Record<string, number> = {
                    PENDING: 1,
                    TRIAL: 2,
                    APPROVED: 3,
                    EXPIRED: 4,
                    SUSPENDED: 5,
                    REJECTED: 6
                };
                const orderA = statusOrder[a.status] || 99;
                const orderB = statusOrder[b.status] || 99;
                if (orderA !== orderB) return orderA - orderB;
                return (a.username || "").localeCompare(b.username || "");
            }
            default:
                return 0;
        }
    });

    // Helper to calculate trial days left
    const getDaysLeft = (endsAt: string | null) => {
        if (!endsAt) return 0;
        const diff = differenceInDays(new Date(endsAt), new Date());
        return Math.max(0, diff);
    };

    // Flatten all unique composite keys across servers
    const allUniqueKeys: string[] = serverLibraries.flatMap(srv => (srv.sections || []).map((sec: any) => `${srv.serverId}:${sec.id}`));
    const totalLibrariesCount = allUniqueKeys.length;
    const allSections = serverLibraries.flatMap(s => s.sections || []);

    // Live calculation for preview
    const liveProrated = calculateProratedBilling({
        startDate: new Date(),
        trialDays: paymentSettings.defaultTrialDays,
        yearlyPrice: paymentSettings.yearlyPrice,
        monthlyPrice: paymentSettings.monthlyPrice,
        renewalMonth: paymentSettings.renewalMonth,
        renewalDay: paymentSettings.renewalDay
    });

    return (
        <div className="space-y-6 w-full min-w-0">
            <div>
                <h3 className="text-xl font-bold tracking-tight text-emerald-700 dark:text-emerald-400">Access Control & User Directory</h3>
                <p className="text-sm text-muted-foreground">
                    Provision accounts, manage Plex library access, configure prorated annual subscriptions & trials, and track member referrals.
                </p>
            </div>

            {/* TOP NAVIGATION TABS */}
            <Tabs defaultValue="users" value={activeTab} onValueChange={handleTabChange} className="w-full space-y-6">
                <TabsList className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-7 bg-card dark:bg-[#121218] border border-border/50 p-1.5 rounded-xl h-auto gap-1.5">
                    <TabsTrigger value="users" className="gap-2 text-xs font-semibold data-[state=active]:bg-primary data-[state=active]:text-primary-foreground min-w-0 py-2">
                        <Users className="h-4 w-4 shrink-0" /> <span className="truncate">User Directory ({users.length})</span>
                    </TabsTrigger>
                    <TabsTrigger value="referrals" className="gap-2 text-xs font-semibold data-[state=active]:bg-primary data-[state=active]:text-primary-foreground min-w-0 py-2">
                        <Trophy className="h-4 w-4 text-amber-700 dark:text-amber-400 shrink-0" /> <span className="truncate">Referrals & Leaderboard</span>
                    </TabsTrigger>
                    <TabsTrigger value="onboarding" className="gap-2 text-xs font-semibold data-[state=active]:bg-primary data-[state=active]:text-primary-foreground min-w-0 py-2 relative">
                        <CreditCard className="h-4 w-4 text-emerald-700 dark:text-emerald-400 shrink-0" /> <span className="truncate">Payment & Onboarding</span>
                        {hasUnsavedChanges && (
                            <span className="h-2 w-2 rounded-full bg-amber-500 animate-pulse ml-1 shrink-0" />
                        )}
                    </TabsTrigger>
                    <TabsTrigger value="scraper" className="gap-2 text-xs font-semibold data-[state=active]:bg-primary data-[state=active]:text-primary-foreground min-w-0 py-2">
                        <DollarSign className="h-4 w-4 text-emerald-700 dark:text-emerald-400 shrink-0" /> <span className="truncate">Email Scraper</span>
                    </TabsTrigger>
                    <TabsTrigger value="approvals" className="gap-2 text-xs font-semibold data-[state=active]:bg-primary data-[state=active]:text-primary-foreground min-w-0 py-2 relative">
                        <ShieldAlert className="h-4 w-4 text-amber-700 dark:text-amber-400 shrink-0" />
                        <span className="truncate">Approval Queue</span>
                        {approvalCounts.pendingCount > 0 && (
                            <span className="ml-1 px-1.5 py-0.5 rounded-full text-[10px] font-black bg-amber-500 text-black animate-pulse">
                                {approvalCounts.pendingCount}
                            </span>
                        )}
                    </TabsTrigger>
                    <TabsTrigger value="sent-emails" className="gap-2 text-xs font-semibold data-[state=active]:bg-primary data-[state=active]:text-primary-foreground min-w-0 py-2 relative">
                        <MailCheck className="h-4 w-4 text-sky-700 dark:text-sky-400 shrink-0" />
                        <span className="truncate">Sent Emails</span>
                        {sentEmailsTotalCount > 0 && (
                            <span className="ml-1 px-1.5 py-0.5 rounded-full text-[10px] font-semibold bg-sky-500/20 text-sky-800 dark:text-sky-300 border border-sky-500/30">
                                {sentEmailsTotalCount}
                            </span>
                        )}
                    </TabsTrigger>
                    <TabsTrigger value="cloudflare" className="gap-2 text-xs font-semibold data-[state=active]:bg-primary data-[state=active]:text-primary-foreground min-w-0 py-2 relative">
                        <Shield className="h-4 w-4 text-orange-700 dark:text-orange-400 shrink-0" />
                        <span className="truncate">Cloudflare Access</span>
                    </TabsTrigger>
                </TabsList>

                {/* ========================================================================= */}
                {/* TAB 1: USERS DIRECTORY & ACCESS CONTROL */}
                {/* ========================================================================= */}
                <TabsContent value="users" className="space-y-6 animate-in fade-in-50 duration-200">
                    {/* PLEX AUTO-SYNC BANNER */}
                    <Card className="border-[#e5a00d]/40 bg-[#e5a00d]/5 backdrop-blur-md shadow-sm hover:border-[#e5a00d]/60 hover:shadow-md transition-all duration-200">
                        <CardContent className="pt-6 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4">
                            <div className="space-y-1">
                                <div className="flex items-center gap-2 font-bold text-foreground">
                                    <Play className="h-4 w-4 text-[#e5a00d] fill-current" />
                                    <span>Plex Friends Auto-Sync</span>
                                </div>
                                <p className="text-xs text-muted-foreground max-w-xl">
                                    Scans your Plex server for friends and automatically provisions approved accounts for them. Updates user details when usernames or emails change without affecting non-Plex registered users.
                                </p>
                                {syncMessage && (
                                    <div className="text-xs text-[#e5a00d] pt-1 font-medium">
                                        {syncMessage}
                                    </div>
                                )}
                            </div>
                            <Button 
                                type="button" 
                                variant="outline"
                                className="border-[#e5a00d]/40 text-[#e5a00d] hover:bg-[#e5a00d]/10 shrink-0 gap-2 h-10 font-semibold transition-all duration-200 hover:ring-2 hover:ring-[#e5a00d]/40 active:scale-95"
                                onClick={handleSyncPlex}
                                disabled={syncingPlex}
                            >
                                {syncingPlex ? <Loader2 className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4" />}
                                Sync Plex Friends Now
                            </Button>
                        </CardContent>
                    </Card>

                    <div className="grid gap-5 grid-cols-1 lg:grid-cols-2">
                        {/* CREATE USER FORM */}
                        <Card className="border-border/50 bg-card/95 dark:bg-[#121218]/80 backdrop-blur-md">
                            <CardHeader>
                                <CardTitle className="flex items-center gap-2 text-lg font-bold">
                                    <UserPlus className="h-5 w-5 text-primary" /> Create Account
                                </CardTitle>
                                <CardDescription>Add a new administrator or pre-approved user.</CardDescription>
                            </CardHeader>
                            <CardContent>
                                <form 
                                    onSubmit={handleCreate} 
                                    className="space-y-4"
                                    autoComplete="off"
                                    data-1p-ignore="true"
                                    data-lpignore="true"
                                >
                                    <div className="space-y-1.5">
                                        <Label className="text-xs font-semibold">Username</Label>
                                        <Input 
                                            name="username" 
                                            placeholder="e.g. jsmith" 
                                            required 
                                            className="bg-background/60" 
                                            autoComplete="off"
                                            data-1p-ignore="true"
                                            data-lpignore="true"
                                        />
                                    </div>
                                    <div className="space-y-1.5">
                                        <Label className="text-xs font-semibold">Email Address</Label>
                                        <Input 
                                            name="email" 
                                            type="email" 
                                            placeholder="user@example.com" 
                                            required 
                                            className="bg-background/60" 
                                            autoComplete="off"
                                            data-1p-ignore="true"
                                            data-lpignore="true"
                                        />
                                    </div>
                                    <div className="space-y-1.5">
                                        <Label className="text-xs font-semibold">Password</Label>
                                        <Input 
                                            name="password" 
                                            type="password" 
                                            required 
                                            placeholder="Minimum 6 characters" 
                                            className="bg-background/60" 
                                            autoComplete="new-password"
                                            data-1p-ignore="true"
                                            data-lpignore="true"
                                        />
                                    </div>
                                    <div className="space-y-1.5">
                                        <Label className="text-xs font-semibold">Role</Label>
                                        <Select name="role" defaultValue="USER">
                                            <SelectTrigger className="bg-background/80"><SelectValue /></SelectTrigger>
                                            <SelectContent>
                                                <SelectItem value="ADMIN">Admin (Full Access & Settings)</SelectItem>
                                                <SelectItem value="SUPER_USER">Super User (Radarr/Sonarr Access)</SelectItem>
                                                <SelectItem value="USER">User (Standard Access)</SelectItem>
                                            </SelectContent>
                                        </Select>
                                    </div>
                                    <Button type="submit" className="w-full font-semibold transition-all duration-200 hover:ring-2 hover:ring-primary/50 hover:shadow-md active:scale-98">
                                        <UserPlus className="h-4 w-4 mr-2" /> Create Approved User
                                    </Button>
                                </form>
                            </CardContent>
                        </Card>

                        {/* CHANGE PASSWORD FORM */}
                        <Card className="border-border/50 bg-card/95 dark:bg-[#121218]/80 backdrop-blur-md">
                            <CardHeader>
                                <CardTitle className="flex items-center gap-2 text-lg font-bold">
                                    <KeyRound className="h-5 w-5 text-primary" /> Change Your Password
                                </CardTitle>
                                <CardDescription>Update your logged-in administrator password.</CardDescription>
                            </CardHeader>
                            <CardContent>
                                <form 
                                    onSubmit={handleChangePassword} 
                                    className="space-y-4"
                                    autoComplete="off"
                                >
                                    {passMsg && (
                                        <div className="text-xs text-emerald-700 dark:text-emerald-400 bg-emerald-500/10 dark:bg-emerald-950/40 border border-emerald-500/40 dark:border-emerald-800/40 p-3 rounded-lg flex items-center gap-2">
                                            <CheckCircle2 className="h-4 w-4 shrink-0" />
                                            <span>{passMsg}</span>
                                        </div>
                                    )}
                                    {passErr && (
                                        <div className="text-xs text-red-700 dark:text-red-400 bg-red-500/10 dark:bg-red-950/40 border border-red-500/40 dark:border-red-800/40 p-3 rounded-lg flex items-center gap-2">
                                            <XCircle className="h-4 w-4 shrink-0" />
                                            <span>{passErr}</span>
                                        </div>
                                    )}
                                    <div className="space-y-1.5">
                                        <Label className="text-xs font-semibold">Current / Temp Password</Label>
                                        <Input 
                                            type="password" required 
                                            value={passCurrent} 
                                            onChange={(e) => setPassCurrent(e.target.value)} 
                                            placeholder="Enter current password"
                                            className="bg-background/60"
                                            autoComplete="current-password"
                                        />
                                    </div>
                                    <div className="space-y-1.5">
                                        <Label className="text-xs font-semibold">New Password</Label>
                                        <Input 
                                            type="password" required 
                                            value={passNew} 
                                            onChange={(e) => setPassNew(e.target.value)} 
                                            placeholder="Minimum 6 characters"
                                            className="bg-background/60"
                                            autoComplete="new-password"
                                        />
                                    </div>
                                    <Button type="submit" disabled={passLoading} className="w-full font-semibold transition-all duration-200 hover:ring-2 hover:ring-primary/50 hover:shadow-md active:scale-98">
                                        {passLoading ? <Loader2 className="h-4 w-4 animate-spin mr-2" /> : <KeyRound className="h-4 w-4 mr-2" />}
                                        Update My Password
                                    </Button>
                                </form>
                            </CardContent>
                        </Card>
                    </div>

                    {/* USER DIRECTORY TABLE & CONTROLS */}
                    <Card className="border-border/50 bg-card/95 dark:bg-[#121218]/80 backdrop-blur-md">
                        <CardHeader className="space-y-4">
                            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                                <div>
                                    <CardTitle className="text-xl font-bold">Existing Users & Access Directory</CardTitle>
                                    <CardDescription>Manage user permissions, Plex library shares, trial expiration timers, and Kindle emails.</CardDescription>
                                </div>
                                <div className="flex items-center gap-2 flex-wrap min-w-0">
                                    <Button 
                                        variant="outline" 
                                        size="sm" 
                                        disabled={syncingPlex}
                                        className="border-[#e5a00d]/40 text-[#e5a00d] hover:bg-[#e5a00d]/10 gap-1.5 font-semibold shrink-0 transition-all duration-200 hover:ring-2 hover:ring-[#e5a00d]/40 active:scale-95"
                                        onClick={handleSyncPlex}
                                        title="Scan live friend access directly from Plex and update all user cards"
                                    >
                                        {syncingPlex ? <Loader2 className="h-4 w-4 animate-spin text-[#e5a00d]" /> : <RefreshCw className="h-4 w-4 text-[#e5a00d]" />}
                                        Scan Live Plex Access
                                    </Button>
                                    <Button 
                                        variant="outline" 
                                        size="sm" 
                                        disabled={restoringAccess}
                                        className="border-primary/40 text-primary hover:bg-primary/10 gap-1.5 font-semibold shrink-0 transition-all duration-200 hover:ring-2 hover:ring-primary/40 active:scale-95"
                                        onClick={handleRestoreAllPlexAccess}
                                        title="Re-synchronize and restore default Plex libraries across all servers for all active users"
                                    >
                                        {restoringAccess ? <Loader2 className="h-4 w-4 animate-spin text-primary" /> : <Layers className="h-4 w-4 text-primary" />}
                                        Restore All Users' Libraries
                                    </Button>
                                    <Button 
                                        variant="outline" 
                                        size="sm" 
                                        className="border-[#5865F2]/40 text-[#5865F2] hover:bg-[#5865F2]/10 gap-1.5 font-semibold shrink-0 transition-all duration-200 hover:ring-2 hover:ring-[#5865F2]/40 active:scale-95 cursor-pointer"
                                        onClick={() => setShowDiscordModal(true)}
                                        title="Open Discord Member & Role Synchronization Center"
                                    >
                                        <Gamepad2 className="h-4 w-4 text-[#5865F2]" />
                                        Discord Role Sync
                                        {users.some(u => u.discordId) && (
                                            <span className="ml-0.5 text-[10px] bg-[#5865F2]/20 text-[#5865F2] px-1.5 py-0.5 rounded-full font-mono font-bold">
                                                {users.filter(u => u.discordId).length}/{users.length}
                                            </span>
                                        )}
                                    </Button>
                                    {pendingUsersCount > 0 && (
                                        <Button 
                                            variant="default" 
                                            size="sm" 
                                            className="bg-emerald-600 hover:bg-emerald-500 text-white gap-1.5 font-semibold shrink-0 transition-all duration-200 hover:ring-2 hover:ring-emerald-400/50 hover:shadow-md active:scale-95"
                                            onClick={handleApproveAllPending}
                                        >
                                            <CheckCheck className="h-4 w-4" /> Approve All Pending ({pendingUsersCount})
                                        </Button>
                                    )}
                                </div>
                            </div>

                            {usersWithSecurityLeaks.length > 0 && (
                                <div className="bg-red-500/15 border-2 border-red-500/60 rounded-xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-red-900 dark:text-red-200 animate-pulse shadow-lg shadow-red-950/40">
                                    <div className="flex items-center gap-3 min-w-0">
                                        <ShieldAlert className="h-6 w-6 text-red-700 dark:text-red-400 shrink-0" />
                                        <div className="min-w-0">
                                            <div className="font-bold text-sm text-red-900 dark:text-red-200">
                                                🚨 CRITICAL SECURITY ALERT: {usersWithSecurityLeaks.length} Inactive User{usersWithSecurityLeaks.length > 1 ? "s Retain" : " Retains"} Active Plex Access!
                                            </div>
                                            <div className="text-xs text-red-800/80 dark:text-red-300/80 truncate">
                                                {usersWithSecurityLeaks.map(u => `${u.username} (${u.status})`).join(", ")} {usersWithSecurityLeaks.length > 1 ? "have" : "has"} active Plex shares that should be immediately revoked.
                                            </div>
                                        </div>
                                    </div>
                                    <Button 
                                        variant="destructive" 
                                        size="sm" 
                                        className="font-bold bg-red-600 hover:bg-red-500 text-white gap-2 shadow shrink-0 active:scale-95 whitespace-nowrap"
                                        disabled={syncingPlex}
                                        onClick={handleSyncPlex}
                                    >
                                        {syncingPlex ? <Loader2 className="h-4 w-4 animate-spin" /> : <ShieldAlert className="h-4 w-4" />}
                                        Scan & Auto-Revoke All Leaks
                                    </Button>
                                </div>
                            )}

                            {restoreStatusMsg && (
                                <div className="p-3 bg-primary/10 border border-primary/30 rounded-lg text-xs flex items-center justify-between gap-2 text-foreground">
                                    <div className="flex items-center gap-2">
                                        <CheckCircle2 className="h-4 w-4 text-emerald-700 dark:text-emerald-400 shrink-0" />
                                        <span>{restoreStatusMsg}</span>
                                    </div>
                                    <Button variant="ghost" size="sm" className="h-6 text-[10px] px-2" onClick={() => setRestoreStatusMsg("")}>
                                        Dismiss
                                    </Button>
                                </div>
                            )}

                            {reminderSuccessMsg && (
                                <div className="p-3 bg-emerald-500/10 border border-emerald-500/30 rounded-lg text-xs flex items-center justify-between gap-2 text-foreground animate-in fade-in">
                                    <div className="flex items-center gap-2">
                                        <CheckCircle2 className="h-4 w-4 text-emerald-700 dark:text-emerald-400 shrink-0" />
                                        <span>{reminderSuccessMsg}</span>
                                    </div>
                                    <Button variant="ghost" size="sm" className="h-6 text-[10px] px-2" onClick={() => setReminderSuccessMsg("")}>
                                        Dismiss
                                    </Button>
                                </div>
                            )}

                            {reminderErrMsg && (
                                <div className="p-3 bg-red-500/10 border border-red-500/30 rounded-lg text-xs flex items-center justify-between gap-2 text-foreground animate-in fade-in">
                                    <div className="flex items-center gap-2">
                                        <XCircle className="h-4 w-4 text-red-700 dark:text-red-400 shrink-0" />
                                        <span>{reminderErrMsg}</span>
                                    </div>
                                    <Button variant="ghost" size="sm" className="h-6 text-[10px] px-2" onClick={() => setReminderErrMsg("")}>
                                        Dismiss
                                    </Button>
                                </div>
                            )}

                            <div className="flex flex-col xl:flex-row items-stretch xl:items-center justify-between gap-3 pt-2 min-w-0">
                                {/* SEARCH INPUT & SORT DROPDOWN */}
                                <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2 flex-1 min-w-0">
                                    <div className="relative flex-1 min-w-0 sm:min-w-[220px]">
                                        <Search className="absolute left-3 top-2.5 h-4 w-4 text-muted-foreground" />
                                        <Input 
                                            placeholder="Search by username, email, referrer..." 
                                            className="pl-9 text-xs h-9 bg-background/60 w-full"
                                            value={searchQuery}
                                            onChange={(e) => setSearchQuery(e.target.value)}
                                        />
                                    </div>
                                    <div className="flex items-center gap-1.5 shrink-0">
                                        <Select value={sortBy} onValueChange={handleSortChange}>
                                            <SelectTrigger className="h-9 text-xs w-full sm:w-[225px] bg-background/60 border-border/50 shrink-0 font-medium cursor-pointer">
                                                <div className="flex items-center gap-2 truncate">
                                                    <ArrowUpDown className="h-3.5 w-3.5 text-primary shrink-0" />
                                                    <SelectValue placeholder="Sort users..." />
                                                </div>
                                            </SelectTrigger>
                                            <SelectContent position="popper" sideOffset={4} className="text-xs bg-popover dark:bg-[#121218] border-border/60 z-[100] min-w-[225px]">
                                                <SelectItem value="joined_desc">Joined: Newest First</SelectItem>
                                                <SelectItem value="joined_asc">Joined: Oldest First</SelectItem>
                                                <SelectItem value="last_login_desc">Last Login: Recent First</SelectItem>
                                                <SelectItem value="last_login_asc">Last Login: Oldest / Never</SelectItem>
                                                <SelectItem value="username_asc">Username: A → Z</SelectItem>
                                                <SelectItem value="username_desc">Username: Z → A</SelectItem>
                                                <SelectItem value="name_asc">Real Name: A → Z</SelectItem>
                                                <SelectItem value="expiration_asc">Expiring Soonest</SelectItem>
                                                <SelectItem value="expiration_desc">Furthest Expiration</SelectItem>
                                                <SelectItem value="status_asc">Account Status</SelectItem>
                                            </SelectContent>
                                        </Select>
                                    </div>
                                </div>

                                {/* STATUS FILTER BUTTONS */}
                                <div className="flex flex-wrap sm:flex-nowrap lg:flex-wrap overflow-x-auto no-scrollbar gap-1 bg-muted/30 p-1 rounded-xl border border-muted/50 text-xs w-full xl:w-auto max-w-full">
                                    <Button 
                                        variant={filterStatus === "ALL" ? "secondary" : "ghost"} 
                                        size="sm" 
                                        className="h-7 text-xs px-2.5 transition-all duration-200 hover:ring-2 hover:ring-primary/40 active:scale-95 font-semibold whitespace-nowrap shrink-0"
                                        onClick={() => setFilterStatus("ALL")}
                                    >
                                        All ({users.length})
                                    </Button>
                                    <Button 
                                        variant={filterStatus === "PENDING" ? "secondary" : "ghost"} 
                                        size="sm" 
                                        className="h-7 text-xs px-2.5 text-amber-700 dark:text-amber-400 transition-all duration-200 hover:ring-2 hover:ring-amber-400/40 active:scale-95 font-semibold whitespace-nowrap shrink-0"
                                        onClick={() => setFilterStatus("PENDING")}
                                    >
                                        Pending ({users.filter(u => u.status === "PENDING").length})
                                    </Button>
                                    <Button 
                                        variant={filterStatus === "TRIAL" ? "secondary" : "ghost"} 
                                        size="sm" 
                                        className="h-7 text-xs px-2.5 text-blue-700 dark:text-blue-400 transition-all duration-200 hover:ring-2 hover:ring-blue-400/40 active:scale-95 font-semibold whitespace-nowrap shrink-0"
                                        onClick={() => setFilterStatus("TRIAL")}
                                    >
                                        Trials ({users.filter(u => u.status === "TRIAL").length})
                                    </Button>
                                    <Button 
                                        variant={filterStatus === "APPROVED" ? "secondary" : "ghost"} 
                                        size="sm" 
                                        className="h-7 text-xs px-2.5 text-emerald-700 dark:text-emerald-400 transition-all duration-200 hover:ring-2 hover:ring-emerald-400/40 active:scale-95 font-semibold whitespace-nowrap shrink-0"
                                        onClick={() => setFilterStatus("APPROVED")}
                                    >
                                        Subscribed ({users.filter(u => u.status === "APPROVED" || !u.status).length})
                                    </Button>
                                    <Button 
                                        variant={filterStatus === "INACTIVE" ? "secondary" : "ghost"} 
                                        size="sm" 
                                        className={`h-7 text-xs px-2.5 transition-all duration-200 active:scale-95 font-semibold whitespace-nowrap shrink-0 ${
                                            usersWithSecurityLeaks.length > 0 
                                                ? "text-red-700 dark:text-red-400 font-bold hover:ring-2 hover:ring-red-500/50" 
                                                : "text-red-700 dark:text-red-400 hover:ring-2 hover:ring-red-400/40"
                                        }`}
                                        onClick={() => setFilterStatus("INACTIVE")}
                                    >
                                        Inactive ({users.filter(u => u.status === "SUSPENDED" || u.status === "EXPIRED" || u.status === "REJECTED").length})
                                        {usersWithSecurityLeaks.length > 0 && (
                                            <Badge variant="destructive" className="ml-1 px-1 py-0 text-[9px] font-mono animate-pulse">
                                                ⚠️ {usersWithSecurityLeaks.length}
                                            </Badge>
                                        )}
                                    </Button>
                                </div>
                            </div>
                        </CardHeader>
                        <CardContent>
                            <div className="space-y-3.5">
                                {/* BULK ACTION ALERTS */}
                                {bulkSuccessMsg && (
                                    <div className="p-3 bg-emerald-500/10 border border-emerald-500/30 rounded-xl text-xs flex items-center justify-between text-emerald-900 dark:text-emerald-200 animate-in fade-in-50">
                                        <div className="flex items-center gap-2">
                                            <CheckCircle2 className="h-4 w-4 text-emerald-700 dark:text-emerald-400 shrink-0" />
                                            <span>{bulkSuccessMsg}</span>
                                        </div>
                                        <Button variant="ghost" size="sm" className="h-5 text-[10px] px-1.5 cursor-pointer" onClick={() => setBulkSuccessMsg("")}>✕</Button>
                                    </div>
                                )}
                                {bulkErrMsg && (
                                    <div className="p-3 bg-red-500/10 border border-red-500/30 rounded-xl text-xs flex items-center justify-between text-red-900 dark:text-red-200 animate-in fade-in-50">
                                        <div className="flex items-center gap-2">
                                            <AlertTriangle className="h-4 w-4 text-red-700 dark:text-red-400 shrink-0" />
                                            <span>{bulkErrMsg}</span>
                                        </div>
                                        <Button variant="ghost" size="sm" className="h-5 text-[10px] px-1.5 cursor-pointer" onClick={() => setBulkErrMsg("")}>✕</Button>
                                    </div>
                                )}

                                {/* BULK SELECTION & ACTIONS TOOLBAR */}
                                {!loading && sortedAndFilteredUsers.length > 0 && (
                                    <div className="space-y-2.5">
                                        {/* Master Select Bar */}
                                        <div className="flex flex-wrap items-center justify-between gap-2.5 p-2.5 bg-muted/20 rounded-xl border border-border/40 text-xs">
                                            <div className="flex items-center gap-2.5">
                                                <input
                                                    type="checkbox"
                                                    id="bulk-select-all"
                                                    checked={sortedAndFilteredUsers.length > 0 && sortedAndFilteredUsers.every(u => selectedUserIds.includes(u.id))}
                                                    onChange={() => handleSelectAllFiltered(sortedAndFilteredUsers)}
                                                    className="h-4 w-4 rounded border-slate-750 bg-muted dark:bg-slate-950 text-amber-500 focus:ring-amber-500/30 cursor-pointer"
                                                />
                                                <label htmlFor="bulk-select-all" className="font-semibold text-foreground cursor-pointer select-none">
                                                    Select All Filtered ({sortedAndFilteredUsers.length})
                                                </label>
                                                {selectedUserIds.length > 0 && (
                                                    <Badge variant="outline" className="text-[11px] bg-amber-500/15 text-amber-800 dark:text-amber-300 border-amber-500/40 font-bold px-2 py-0.5">
                                                        {selectedUserIds.length} user{selectedUserIds.length === 1 ? "" : "s"} selected
                                                    </Badge>
                                                )}
                                            </div>
                                            {selectedUserIds.length > 0 && (
                                                <Button
                                                    variant="ghost"
                                                    size="sm"
                                                    onClick={handleClearSelected}
                                                    className="h-6 text-[11px] text-muted-foreground hover:text-foreground px-2 cursor-pointer"
                                                >
                                                    Deselect All
                                                </Button>
                                            )}
                                        </div>

                                        {/* Action Bar when users selected */}
                                        {selectedUserIds.length > 0 && (
                                            <div className="p-3.5 bg-gradient-to-r from-amber-500/10 dark:from-amber-950/35 via-card dark:via-slate-900/90 to-muted/60 dark:to-slate-950/80 rounded-xl border border-amber-500/45 shadow-lg space-y-2.5 animate-in fade-in-50">
                                                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                                                    <div className="flex items-center gap-2">
                                                        <Sparkles className="h-4 w-4 text-amber-700 dark:text-amber-400 shrink-0" />
                                                        <span className="text-xs font-bold text-amber-900 dark:text-amber-200">
                                                            Bulk Actions for {selectedUserIds.length} Selected User{selectedUserIds.length === 1 ? "" : "s"}:
                                                        </span>
                                                    </div>
                                                    {bulkUpdating && (
                                                        <span className="text-xs text-amber-800 dark:text-amber-300 flex items-center gap-1.5 font-medium">
                                                            <Loader2 className="h-3.5 w-3.5 animate-spin" /> Processing bulk update...
                                                        </span>
                                                    )}
                                                </div>

                                                <div className="flex items-center gap-2 flex-wrap pt-1">
                                                    {/* Primary User-Requested Action: Subscribed through End of Year */}
                                                    <Button
                                                        type="button"
                                                        size="sm"
                                                        disabled={bulkUpdating}
                                                        onClick={() => handleBulkSetSubscription("REST_OF_YEAR")}
                                                        className="h-8 px-3 text-xs font-bold bg-amber-500 hover:bg-amber-400 text-black shadow-md shadow-amber-500/20 active:scale-95 transition-all gap-1.5 cursor-pointer"
                                                    >
                                                        <Calendar className="h-3.5 w-3.5 text-black" />
                                                        Subscribed Through End of {new Date().getFullYear()} (Dec 31)
                                                    </Button>

                                                    <Button
                                                        type="button"
                                                        size="sm"
                                                        variant="outline"
                                                        disabled={bulkUpdating}
                                                        onClick={() => handleBulkSetSubscription("1_YEAR")}
                                                        className="h-8 px-2.5 text-xs font-semibold border-amber-500/30 hover:bg-amber-500/10 text-amber-900 dark:text-amber-200 gap-1.5 cursor-pointer"
                                                    >
                                                        <Clock className="h-3.5 w-3.5" />
                                                        +1 Full Year
                                                    </Button>

                                                    <Button
                                                        type="button"
                                                        size="sm"
                                                        variant="outline"
                                                        disabled={bulkUpdating}
                                                        onClick={() => handleBulkSetSubscription("30_DAYS")}
                                                        className="h-8 px-2.5 text-xs font-semibold border-border/60 hover:bg-accent dark:hover:bg-white/5 text-foreground gap-1.5 cursor-pointer"
                                                    >
                                                        +30 Days
                                                    </Button>

                                                    <Button
                                                        type="button"
                                                        size="sm"
                                                        variant="outline"
                                                        disabled={bulkUpdating}
                                                        onClick={() => handleBulkSetSubscription("PERMANENT")}
                                                        className="h-8 px-2.5 text-xs font-semibold border-emerald-500/30 hover:bg-emerald-500/10 text-emerald-800 dark:text-emerald-300 gap-1.5 cursor-pointer"
                                                    >
                                                        <CheckCircle2 className="h-3.5 w-3.5" />
                                                        Permanent / Lifetime
                                                    </Button>

                                                    <Button
                                                        type="button"
                                                        size="sm"
                                                        variant="outline"
                                                        disabled={bulkUpdating}
                                                        onClick={() => {
                                                            const now = new Date();
                                                            const eoy = new Date(now.getFullYear(), 11, 31);
                                                            setBulkCustomDate(format(eoy, "yyyy-MM-dd"));
                                                            setShowBulkCustomModal(true);
                                                        }}
                                                        className="h-8 px-2.5 text-xs font-semibold border-border/60 hover:bg-accent dark:hover:bg-white/5 text-amber-800 dark:text-amber-300 gap-1.5 cursor-pointer"
                                                    >
                                                        <SlidersHorizontal className="h-3.5 w-3.5" />
                                                        Custom Date...
                                                    </Button>

                                                    <Button
                                                        type="button"
                                                        size="sm"
                                                        variant="outline"
                                                        disabled={bulkUpdating}
                                                        onClick={() => handleBulkSetSubscription("SUSPENDED")}
                                                        className="h-8 px-2.5 text-xs font-semibold border-red-500/30 hover:bg-red-500/10 text-red-800 dark:text-red-300 gap-1.5 cursor-pointer sm:ml-auto"
                                                    >
                                                        <PauseCircle className="h-3.5 w-3.5" />
                                                        Suspend Selected
                                                    </Button>
                                                </div>
                                            </div>
                                        )}
                                    </div>
                                )}

                                {usersError && (
                                    <div className="p-4 bg-red-500/10 border border-red-500/30 rounded-xl text-xs flex flex-wrap items-center justify-between gap-3 text-red-900 dark:text-red-200">
                                        <div className="flex items-center gap-2">
                                            <AlertTriangle className="h-4 w-4 text-red-700 dark:text-red-400 shrink-0" />
                                            <span><strong className="font-semibold">User directory failed to load:</strong> {usersError}</span>
                                        </div>
                                        <Button
                                            type="button"
                                            variant="outline"
                                            size="sm"
                                            onClick={() => loadUsers()}
                                            className="h-7 text-xs border-red-500/40 bg-red-500/15 hover:bg-red-500/25 text-red-900 dark:text-red-200 gap-1.5 cursor-pointer"
                                        >
                                            <RefreshCw className="h-3.5 w-3.5" />
                                            Retry
                                        </Button>
                                    </div>
                                )}

                                {loading ? (
                                    <div className="text-sm text-muted-foreground flex items-center gap-2 p-6 justify-center">
                                        <Loader2 className="h-5 w-5 animate-spin text-emerald-700 dark:text-emerald-400" /> Loading user directory...
                                    </div>
                                ) : sortedAndFilteredUsers.length === 0 ? (
                                    <div className="text-sm text-muted-foreground p-8 text-center border border-dashed border-border/40 rounded-xl bg-muted/10">
                                        {usersError ? "Unable to display users until the directory request succeeds." : "No matching users found."}
                                    </div>
                                ) : (
                                    sortedAndFilteredUsers.map((user) => {
                                        const isTrial = user.status === "TRIAL";
                                        const isSuspended = user.status === "SUSPENDED";
                                        const isExpired = user.status === "EXPIRED";
                                        const isPending = user.status === "PENDING";
                                        const isRejected = user.status === "REJECTED";
                                        const isInactive = isExpired || isSuspended || isRejected || isPending;
                                        const isAdmin = user.role === "ADMIN";
                                        const daysLeft = isTrial ? getDaysLeft(user.trialEndsAt) : null;
                                        const reminderInfo = getNextRenewalReminderInfo({
                                            user,
                                            settings: paymentSettings
                                        });

                                        // Calculate actual active libraries scanned from Plex
                                        const actualPlexShareCount = (() => {
                                            if (isAdmin && serverLibraries && serverLibraries.length > 0) {
                                                return serverLibraries.reduce((acc, srv) => acc + (srv.sections?.length || 0), 0);
                                            }
                                            const plexSourceKeys = (user.plexLibrarySectionIds || user.selectedPlexLibrarySectionIds || "").trim();
                                            if (!plexSourceKeys) {
                                                return 0;
                                            }
                                            const rawKeys = plexSourceKeys.split(",").map((s: string) => s.trim()).filter(Boolean);
                                            if (rawKeys.length === 0) return 0;
                                            if (serverLibraries && serverLibraries.length > 0) {
                                                let count = 0;
                                                for (const srv of serverLibraries) {
                                                    for (const sec of srv.sections || []) {
                                                        const fullKey = `${srv.serverId}:${sec.id}`;
                                                        const altFullKey = sec.key ? `${srv.serverId}:${sec.key}` : null;
                                                        const rawKey = String(sec.id);
                                                        const altRawKey = sec.key ? String(sec.key) : null;
                                                        if (
                                                            rawKeys.includes(fullKey) || 
                                                            (altFullKey && rawKeys.includes(altFullKey)) || 
                                                            rawKeys.includes(rawKey) || 
                                                            (altRawKey && rawKeys.includes(altRawKey)) ||
                                                            rawKeys.some((k: string) => {
                                                                if (k.includes(":")) {
                                                                    const [kSrv, kSec] = k.split(":");
                                                                    const srvMatches = kSrv.toLowerCase() === srv.serverId.toLowerCase() || 
                                                                                       (srv.serverName && kSrv.toLowerCase() === srv.serverName.toLowerCase());
                                                                    if (!srvMatches) return false;
                                                                    return kSec === String(sec.id) || (sec.key && kSec === String(sec.key));
                                                                }
                                                                return k === String(sec.id) || (sec.key && k === String(sec.key));
                                                            })
                                                        ) {
                                                            count++;
                                                        }
                                                    }
                                                }
                                                if (count > 0) return count;
                                            }
                                            return new Set(rawKeys).size;
                                        })();

                                        // Security leak: inactive account that still retains active shares on Plex
                                        const hasSecurityLeak = isInactive && !isAdmin && actualPlexShareCount > 0;

                                        const userLibraryCount = (() => {
                                            if (isAdmin && serverLibraries && serverLibraries.length > 0) {
                                                return serverLibraries.reduce((acc, srv) => acc + (srv.sections?.length || 0), 0);
                                            }

                                            if (hasSecurityLeak) {
                                                return actualPlexShareCount;
                                            }

                                            // Clean inactive account with no shares
                                            if (isInactive) {
                                                return 0;
                                            }

                                            // Non-admin active user: ONLY count explicit configured/shared libraries
                                            const explicitKeys = (user.selectedPlexLibrarySectionIds || user.plexLibrarySectionIds || "").trim();
                                            if (!explicitKeys) {
                                                return 0;
                                            }

                                            const rawKeys = explicitKeys.split(",").map((s: string) => s.trim()).filter(Boolean);
                                            if (rawKeys.length === 0) return 0;

                                            if (serverLibraries && serverLibraries.length > 0) {
                                                let count = 0;
                                                for (const srv of serverLibraries) {
                                                    for (const sec of srv.sections || []) {
                                                        const fullKey = `${srv.serverId}:${sec.id}`;
                                                        const altFullKey = sec.key ? `${srv.serverId}:${sec.key}` : null;
                                                        const rawKey = String(sec.id);
                                                        const altRawKey = sec.key ? String(sec.key) : null;
                                                        if (
                                                            rawKeys.includes(fullKey) || 
                                                            (altFullKey && rawKeys.includes(altFullKey)) || 
                                                            rawKeys.includes(rawKey) || 
                                                            (altRawKey && rawKeys.includes(altRawKey)) ||
                                                            rawKeys.some((k: string) => {
                                                                if (k.includes(":")) {
                                                                    const [kSrv, kSec] = k.split(":");
                                                                    const srvMatches = kSrv.toLowerCase() === srv.serverId.toLowerCase() || 
                                                                                       (srv.serverName && kSrv.toLowerCase() === srv.serverName.toLowerCase());
                                                                    if (!srvMatches) return false;
                                                                    return kSec === String(sec.id) || (sec.key && kSec === String(sec.key));
                                                                }
                                                                return k === String(sec.id) || (sec.key && k === String(sec.key));
                                                            })
                                                        ) {
                                                            count++;
                                                        }
                                                    }
                                                }
                                                return count;
                                            }

                                            return new Set(rawKeys).size;
                                        })();

                                        return (
                                            <div 
                                                key={user.id} 
                                                className={`p-4 rounded-xl border transition-all duration-200 space-y-3 ${
                                                    selectedUserIds.includes(user.id)
                                                        ? "bg-amber-500/10 border-amber-500/80 shadow-md shadow-amber-500/10 ring-1 ring-amber-500/50"
                                                        : hasSecurityLeak
                                                        ? "bg-red-500/10 dark:bg-red-950/30 border-2 border-red-500 shadow-lg shadow-red-950/50"
                                                        : isPending 
                                                        ? "bg-amber-500/10 border-amber-500/40 hover:border-amber-500/60" 
                                                        : isSuspended || isExpired || isRejected
                                                        ? "bg-red-500/5 border-red-500/30 hover:border-red-500/50"
                                                        : "bg-card/95 dark:bg-[#101014]/90 border-border/50 hover:border-primary/40 hover:shadow-sm"
                                                }`}
                                            >
                                                {/* SECURITY LEAK BANNER */}
                                                {hasSecurityLeak && (
                                                    <div className="bg-red-500/20 border border-red-500/60 rounded-lg p-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3 shadow-md">
                                                        <div className="flex items-center gap-2.5 min-w-0">
                                                            <ShieldAlert className="h-5 w-5 text-red-700 dark:text-red-400 shrink-0 animate-bounce" />
                                                            <div className="min-w-0">
                                                                <div className="text-xs font-bold text-red-900 dark:text-red-200 flex items-center gap-1.5 flex-wrap">
                                                                    <span>🚨 CRITICAL SECURITY LEAK: Unauthorized Plex Access Detected</span>
                                                                    <Badge variant="destructive" className="text-[10px] px-1.5 py-0 font-mono uppercase">
                                                                        {user.status}
                                                                    </Badge>
                                                                </div>
                                                                <div className="text-[11px] text-red-800/90 dark:text-red-300/90 mt-0.5">
                                                                    This account is inactive ({user.status}) but still retains active sharing permissions for <span className="font-bold underline text-foreground dark:text-white">{actualPlexShareCount} Plex librar{actualPlexShareCount === 1 ? "y" : "ies"}</span> on the server.
                                                                </div>
                                                            </div>
                                                        </div>
                                                        <Button 
                                                            size="sm" 
                                                            variant="destructive" 
                                                            className="h-8 px-3 text-xs font-bold gap-1.5 bg-red-600 hover:bg-red-500 text-white shadow-md shrink-0 active:scale-95 whitespace-nowrap"
                                                            onClick={() => handleForceRevoke(user.id, user.username)}
                                                            disabled={revokingUserId === user.id}
                                                            title="Immediately revoke all Plex shares and terminate active playback sessions"
                                                        >
                                                            {revokingUserId === user.id ? (
                                                                <>
                                                                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                                                                    Revoking...
                                                                </>
                                                            ) : (
                                                                <>
                                                                    <ShieldAlert className="h-3.5 w-3.5" />
                                                                    🚨 Revoke Now
                                                                </>
                                                            )}
                                                        </Button>
                                                    </div>
                                                )}
                                                {/* TOP ROW: USER INFO & BADGES */}
                                                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
                                                    <div className="flex items-center gap-3 min-w-0 flex-1">
                                                        {!isAdmin && (
                                                            <input
                                                                type="checkbox"
                                                                checked={selectedUserIds.includes(user.id)}
                                                                onChange={() => toggleSelectUser(user.id)}
                                                                className="w-4 h-4 rounded border-border/60 bg-muted/30 text-amber-500 focus:ring-amber-500/50 cursor-pointer accent-amber-500 shrink-0"
                                                                title={`Select ${user.username} for bulk actions`}
                                                            />
                                                        )}
                                                        <div className="h-10 w-10 rounded-full bg-primary/10 flex items-center justify-center shrink-0 border border-primary/20">
                                                            {user.role === "ADMIN" ? <Shield className="h-5 w-5 text-primary" /> : <User className="h-5 w-5 text-muted-foreground" />}
                                                        </div>
                                                        <div className="min-w-0 space-y-0.5 flex-1">
                                                            <div className="flex items-center gap-2 flex-wrap">
                                                                <span className="font-bold text-base text-foreground truncate">{user.username}</span>
                                                                {editingNameUserId === user.id ? (
                                                                    <div className="flex items-center gap-1">
                                                                        <Input 
                                                                            className="h-6 text-xs bg-background/90 px-1.5 py-0 font-medium w-36" 
                                                                            placeholder="Real Name (e.g. John Doe)"
                                                                            value={nameInput}
                                                                            onChange={(e) => setNameInput(e.target.value)}
                                                                            autoFocus
                                                                        />
                                                                        <Button size="sm" className="h-6 px-2 text-[10px] bg-emerald-600 hover:bg-emerald-500 text-white shrink-0 font-semibold" onClick={() => handleSaveName(user.id)}>
                                                                            Save
                                                                        </Button>
                                                                        <Button size="sm" variant="ghost" className="h-6 px-1.5 text-[10px] shrink-0" onClick={() => setEditingNameUserId(null)}>
                                                                            ✕
                                                                        </Button>
                                                                    </div>
                                                                ) : (
                                                                    <div className="flex items-center gap-1">
                                                                        {user.name ? (
                                                                            <span className="text-xs font-semibold text-primary/90 bg-primary/10 px-1.5 py-0.5 rounded border border-primary/20">
                                                                                {user.name}
                                                                            </span>
                                                                        ) : (
                                                                            <span className="text-[11px] text-muted-foreground/70">
                                                                                (No Name)
                                                                            </span>
                                                                        )}
                                                                        <Button 
                                                                            variant="ghost" 
                                                                            size="icon" 
                                                                            className="h-5 w-5 text-muted-foreground/70 hover:text-foreground shrink-0"
                                                                            onClick={() => {
                                                                                setEditingNameUserId(user.id);
                                                                                setNameInput(user.name || "");
                                                                            }}
                                                                            title="Edit Real Name"
                                                                        >
                                                                            <Edit2 className="h-2.5 w-2.5" />
                                                                        </Button>
                                                                    </div>
                                                                )}
                                                                <Badge variant={user.role === "ADMIN" ? "default" : "secondary"} className="text-[10px] font-bold shrink-0">
                                                                    {user.role || "USER"}
                                                                </Badge>
                                                            </div>
                                                            <div className="text-xs text-muted-foreground flex items-center gap-1.5 truncate">
                                                                <Mail className="h-3.5 w-3.5 shrink-0 text-muted-foreground/70" />
                                                                {editingEmailUserId === user.id ? (
                                                                    <div className="flex items-center gap-1">
                                                                        <Input 
                                                                            className="h-6 text-xs bg-background/90 px-1.5 py-0 font-mono w-44" 
                                                                            placeholder="user@example.com"
                                                                            value={userEmailInput}
                                                                            onChange={(e) => setUserEmailInput(e.target.value)}
                                                                            autoFocus
                                                                        />
                                                                        <Button size="sm" className="h-6 px-2 text-[10px] bg-emerald-600 hover:bg-emerald-500 text-white shrink-0 font-semibold" onClick={() => handleSaveUserEmail(user.id)}>
                                                                            Save
                                                                        </Button>
                                                                        <Button size="sm" variant="ghost" className="h-6 px-1.5 text-[10px] shrink-0" onClick={() => setEditingEmailUserId(null)}>
                                                                            ✕
                                                                        </Button>
                                                                    </div>
                                                                ) : (
                                                                    <div className="flex items-center gap-1 truncate">
                                                                        <span className="truncate">{user.email || "No Email Associated"}</span>
                                                                        <Button 
                                                                            variant="ghost" 
                                                                            size="icon" 
                                                                            className="h-5 w-5 text-muted-foreground/70 hover:text-foreground shrink-0"
                                                                            onClick={() => {
                                                                                setEditingEmailUserId(user.id);
                                                                                setUserEmailInput(user.email || "");
                                                                            }}
                                                                            title="Edit Email Address"
                                                                        >
                                                                            <Edit2 className="h-2.5 w-2.5" />
                                                                        </Button>
                                                                    </div>
                                                                )}
                                                            </div>
                                                        </div>
                                                    </div>

                                                    {/* STATUS & ATTRIBUTION BADGES */}
                                                    <div className="flex flex-wrap items-center gap-1.5 shrink-0 sm:self-center">
                                                        {user.parentUserId && (
                                                            <Badge variant="outline" className="bg-sky-500/20 text-sky-800 dark:text-sky-300 border-sky-500/40 text-xs font-bold gap-1">
                                                                Sub-Account of @{user.parentUser?.username || "Parent"}
                                                            </Badge>
                                                        )}
                                                        {user.accountType && user.accountType !== "STANDARD" && (
                                                            <Badge variant="outline" className="bg-sky-500/15 text-sky-800 dark:text-sky-300 border-sky-500/40 text-xs font-semibold">
                                                                {user.accountType === "KID" ? "Kid Profile" : "Living Room"}
                                                            </Badge>
                                                        )}
                                                        {user.subAccountLabel && (
                                                            <Badge variant="outline" className="bg-muted/40 text-muted-foreground border-border/40 text-[11px]">
                                                                "{user.subAccountLabel}"
                                                            </Badge>
                                                        )}
                                                        {isAdmin ? (
                                                            <Badge variant="outline" className="bg-sky-500/20 text-sky-800 dark:text-sky-300 border-sky-500/40 text-xs font-bold gap-1">
                                                                <Shield className="h-3 w-3 text-sky-700 dark:text-sky-400" /> Platform Administrator
                                                            </Badge>
                                                        ) : user.membershipTier === "TIER_2_VIP" ? (
                                                            <Badge variant="outline" className="bg-amber-500/20 text-amber-800 dark:text-amber-300 border-amber-500/40 text-xs font-bold">
                                                                Tier 2 (Managed Support)
                                                            </Badge>
                                                        ) : user.membershipTier === "TRIAL" ? (
                                                            <Badge variant="outline" className="bg-blue-500/20 text-blue-800 dark:text-blue-300 border-blue-500/40 text-xs font-bold">
                                                                Trial Pass
                                                            </Badge>
                                                        ) : (
                                                            <Badge variant="outline" className="bg-emerald-500/20 text-emerald-800 dark:text-emerald-300 border-emerald-500/40 text-xs font-semibold">
                                                                ⭐ Tier 1 (Regular)
                                                            </Badge>
                                                        )}
                                                        {user.discordId ? (
                                                            <Badge 
                                                                variant="outline" 
                                                                className="bg-[#5865F2]/20 text-[#5865F2] border-[#5865F2]/40 text-xs font-semibold gap-1 cursor-pointer hover:bg-[#5865F2]/30 transition-colors"
                                                                onClick={() => setShowDiscordModal(true)}
                                                                title={`Discord Linked: @${user.discordUsername || user.discordId} (${user.discordId})\nClick to manage Discord roles & mappings`}
                                                            >
                                                                <Gamepad2 className="h-3 w-3 text-[#5865F2]" />
                                                                <span>@{user.discordUsername || "Linked"}</span>
                                                            </Badge>
                                                        ) : (
                                                            <Badge 
                                                                variant="outline" 
                                                                className="bg-muted/30 text-muted-foreground/60 border-border/40 text-[10px] gap-1 cursor-pointer hover:text-foreground hover:bg-muted/50 transition-colors"
                                                                onClick={() => setShowDiscordModal(true)}
                                                                title="No Discord account linked. Click to link and sync roles."
                                                            >
                                                                <Gamepad2 className="h-2.5 w-2.5 opacity-50" />
                                                                <span>Unlinked</span>
                                                            </Badge>
                                                        )}
                                                        {(() => {
                                                            let userAddonList: string[] = [];
                                                            try {
                                                                if (user.enabledAddons) userAddonList = JSON.parse(user.enabledAddons);
                                                            } catch {}
                                                            if (userAddonList.length === 0) return null;
                                                            return (
                                                                <Badge 
                                                                    variant="outline" 
                                                                    className="bg-amber-500/15 text-amber-800 dark:text-amber-300 border-amber-500/30 text-xs font-semibold gap-1 cursor-pointer hover:bg-amber-500/25 transition-colors"
                                                                    onClick={() => {
                                                                        setSubModalUser(user);
                                                                        setShowCustomTrialScreen(false);
                                                                        setCustomTrialDaysInput(paymentSettings.defaultTrialDays || 7);
                                                                        setSubSuccessMsg("");
                                                                        setSubErrMsg("");
                                                                    }}
                                                                    title={`Active Add-ons:\n${userAddonList.map((id: string) => `• ${adminAddonsCatalog.find((a: any) => a.id === id)?.name || id}`).join("\n")}`}
                                                                >
                                                                    <Zap className="h-3 w-3 text-amber-700 dark:text-amber-400" />
                                                                    {userAddonList.length} Add-on{userAddonList.length > 1 ? "s" : ""}
                                                                </Badge>
                                                            );
                                                        })()}
                                                        {user.subAccounts && user.subAccounts.length > 0 && (
                                                            <Badge 
                                                                variant="outline" 
                                                                className="bg-sky-500/15 text-sky-800 dark:text-sky-300 border-sky-500/40 text-[10px] font-semibold cursor-help"
                                                                title={`Linked Household Profiles:\n${user.subAccounts.map((s: any) => `• ${s.subAccountLabel || s.username} (${s.accountType === "KID" ? "Kid Profile" : "Living Room"})`).join("\n")}`}
                                                            >
                                                                {user.subAccounts.length} Sub-Account{user.subAccounts.length > 1 ? "s" : ""}
                                                            </Badge>
                                                        )}
                                                        {isPending && (
                                                            <Badge variant="outline" className="bg-amber-500/20 text-amber-800 dark:text-amber-300 border-amber-500/40 text-xs gap-1 font-bold">
                                                                <Clock className="h-3 w-3" /> Pending Approval
                                                            </Badge>
                                                        )}
                                                        {!isAdmin && isTrial && (
                                                            <Badge variant="outline" className="bg-blue-500/20 text-blue-800 dark:text-blue-300 border-blue-500/40 text-xs gap-1 font-bold">
                                                                <Timer className="h-3 w-3" /> Trial ({daysLeft}d left)
                                                            </Badge>
                                                        )}
                                                        {!isAdmin && user.status === "APPROVED" && user.subscriptionEndsAt && (
                                                            <Badge variant="outline" className="bg-emerald-500/20 text-emerald-800 dark:text-emerald-300 border-emerald-500/40 text-xs gap-1 font-semibold">
                                                                <CheckCircle2 className="h-3 w-3" /> {user.subscriptionCadence === "MONTHLY" ? "Monthly Plan" : "Annual Plan"} ({format(new Date(user.subscriptionEndsAt), "MMM d, yyyy")})
                                                            </Badge>
                                                        )}
                                                        {/* NEXT RENEWAL REMINDER BADGE */}
                                                        {!isAdmin && user.status === "APPROVED" && user.subscriptionEndsAt && (
                                                            reminderInfo.status === "paid" ? (
                                                                <Badge 
                                                                    variant="outline" 
                                                                    className="bg-emerald-500/15 text-emerald-800 dark:text-emerald-300 border-emerald-500/30 text-[10px] gap-1 font-semibold cursor-help"
                                                                    title={reminderInfo.details}
                                                                >
                                                                    <CheckCircle2 className="h-3 w-3 text-emerald-700 dark:text-emerald-400" /> Paid / Cycle Covered
                                                                </Badge>
                                                            ) : reminderInfo.status === "due_today" ? (
                                                                <Badge 
                                                                    variant="outline" 
                                                                    className="bg-amber-500/20 text-amber-900 dark:text-amber-200 border-amber-500/50 text-[10px] gap-1 font-bold animate-pulse cursor-help"
                                                                    title={reminderInfo.details}
                                                                >
                                                                    <BellRing className="h-3 w-3 text-amber-800 dark:text-amber-300" /> Reminder Due Today ({reminderInfo.nextMilestoneDays}d notice)
                                                                </Badge>
                                                            ) : reminderInfo.status === "scheduled" ? (
                                                                <Badge 
                                                                    variant="outline" 
                                                                    className="bg-blue-500/15 text-blue-800 dark:text-blue-300 border-blue-500/30 text-[10px] gap-1 font-medium cursor-help"
                                                                    title={reminderInfo.details}
                                                                >
                                                                    <BellRing className="h-3 w-3 text-blue-700 dark:text-blue-400" /> Next Reminder: {reminderInfo.badgeText}
                                                                </Badge>
                                                            ) : reminderInfo.status === "all_sent" ? (
                                                                <Badge 
                                                                    variant="outline" 
                                                                    className="bg-muted/40 text-muted-foreground border-border/40 text-[10px] gap-1 font-medium cursor-help"
                                                                    title={reminderInfo.details}
                                                                >
                                                                    <Check className="h-3 w-3 text-muted-foreground" /> All Reminders Sent
                                                                </Badge>
                                                            ) : null
                                                        )}
                                                        {!isAdmin && user.status === "TRIAL" && user.trialEndsAt && (
                                                            reminderInfo.status === "due_today" ? (
                                                                <Badge 
                                                                    variant="outline" 
                                                                    className="bg-amber-500/20 text-amber-900 dark:text-amber-200 border-amber-500/50 text-[10px] gap-1 font-bold animate-pulse cursor-help"
                                                                    title={reminderInfo.details}
                                                                >
                                                                    <BellRing className="h-3 w-3 text-amber-800 dark:text-amber-300" /> Trial Notice Due Today
                                                                </Badge>
                                                            ) : reminderInfo.status === "scheduled" ? (
                                                                <Badge 
                                                                    variant="outline" 
                                                                    className="bg-blue-500/15 text-blue-800 dark:text-blue-300 border-blue-500/30 text-[10px] gap-1 font-medium cursor-help"
                                                                    title={reminderInfo.badgeText}
                                                                >
                                                                    <BellRing className="h-3 w-3 text-blue-700 dark:text-blue-400" /> Next Notice: {reminderInfo.badgeText}
                                                                </Badge>
                                                            ) : null
                                                        )}
                                                        {!isAdmin && user.lastRenewalReminderSentAt && (
                                                            <Badge variant="outline" className="bg-amber-500/15 text-amber-800 dark:text-amber-300 border-amber-500/30 text-[10px] gap-1 font-medium" title={`Last renewal reminder dispatched on ${format(new Date(user.lastRenewalReminderSentAt), "MMM d, yyyy h:mm a")}`}>
                                                                <CalendarClock className="h-3 w-3 text-amber-700 dark:text-amber-400" /> Reminder Sent ({format(new Date(user.lastRenewalReminderSentAt), "MMM d")})
                                                            </Badge>
                                                        )}
                                                        {(isAdmin || (user.status === "APPROVED" && !user.subscriptionEndsAt)) && (
                                                            <Badge variant="outline" className="bg-emerald-500/20 text-emerald-800 dark:text-emerald-300 border-emerald-500/40 text-xs gap-1 font-semibold">
                                                                <CheckCircle2 className="h-3 w-3" /> Permanent Access
                                                            </Badge>
                                                        )}
                                                        {isSuspended && (
                                                            <Badge variant="outline" className="bg-red-500/20 text-red-800 dark:text-red-300 border-red-500/40 text-xs font-bold">
                                                                Suspended
                                                            </Badge>
                                                        )}
                                                        {isExpired && (
                                                            <Badge variant="outline" className="bg-orange-500/20 text-orange-800 dark:text-orange-300 border-orange-500/40 text-xs font-bold">
                                                                Expired
                                                            </Badge>
                                                        )}
                                                        {isRejected && (
                                                            <Badge variant="outline" className="bg-red-500/20 text-red-800 dark:text-red-300 border-red-500/40 text-xs font-bold">
                                                                Rejected
                                                            </Badge>
                                                        )}
                                                        {user.accountCredit > 0 && (
                                                            <Badge variant="outline" className="bg-amber-500/20 text-amber-800 dark:text-amber-300 border-amber-500/40 text-xs gap-1 font-semibold" title={`Account Credit Balance: $${user.accountCredit.toFixed(2)}`}>
                                                                <DollarSign className="h-3 w-3 text-amber-700 dark:text-amber-400" /> Credit: ${user.accountCredit.toFixed(2)}
                                                            </Badge>
                                                        )}
                                                        {user.lastPaymentAmount && (
                                                            <Badge variant="outline" className="bg-emerald-500/15 text-emerald-800 dark:text-emerald-300 border-emerald-500/30 text-[10px] gap-1 font-medium" title={`Last payment: $${user.lastPaymentAmount.toFixed(2)} on ${user.lastPaymentDate ? format(new Date(user.lastPaymentDate), "MMM d, yyyy") : "N/A"}${user.lastPaymentProvider ? ` via ${user.lastPaymentProvider}` : ""}`}>
                                                                <CreditCard className="h-3 w-3 text-emerald-700 dark:text-emerald-400" /> Last: ${user.lastPaymentAmount.toFixed(2)}
                                                            </Badge>
                                                        )}
                                                        {user.referredBy?.username && (
                                                            <Badge variant="outline" className="bg-amber-500/15 text-amber-800 dark:text-amber-300 border-amber-500/40 text-xs gap-1 font-medium" title={`Invited by @${user.referredBy.username}`}>
                                                                <Gift className="h-3 w-3" /> @{user.referredBy.username}
                                                                <button
                                                                    type="button"
                                                                    onClick={(e) => {
                                                                        e.stopPropagation();
                                                                        handleUnlinkReferral(user.id);
                                                                    }}
                                                                    className="ml-1 text-muted-foreground hover:text-red-700 dark:hover:text-red-400 text-[10px] cursor-pointer"
                                                                    title="Unlink referral"
                                                                >
                                                                    ✕
                                                                </button>
                                                            </Badge>
                                                        )}
                                                        {user.referrals && user.referrals.length > 0 && (
                                                            <Badge 
                                                                variant="outline" 
                                                                className="bg-amber-500/20 text-amber-800 dark:text-amber-300 border-amber-500/40 text-xs gap-1 font-semibold cursor-pointer hover:bg-amber-500/30 transition-colors tabular-nums"
                                                                onClick={() => handleOpenCreditReferralModal(user)}
                                                                title={`Friends Referred:\n${user.referrals.map((r: any) => `• @${r.username} (${r.status === 'APPROVED' || r.convertedAt ? 'Converted 1 Mo Free' : r.status})`).join('\n')}`}
                                                            >
                                                                <Trophy className="h-3 w-3 text-amber-700 dark:text-amber-400" />
                                                                {user.referrals.length} Ref{user.referrals.length > 1 ? "s" : ""} ({user.referrals.filter((r: any) => r.status === "APPROVED" || r.convertedAt).length} Converted)
                                                            </Badge>
                                                        )}
                                                    </div>
                                                </div>

                                                {/* MIDDLE ROW: METADATA GRID (KINDLE, LIBRARIES, DATES, PAYMENTS) */}
                                                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2 text-xs bg-background/50 p-2.5 rounded-lg border border-border/40">
                                                    {/* SEND-TO-KINDLE */}
                                                    <div className="flex items-center gap-1.5 min-w-0">
                                                        <Send className="h-3.5 w-3.5 text-amber-700 dark:text-amber-400 shrink-0" />
                                                        {editingKindleUserId === user.id ? (
                                                            <div className="flex items-center gap-1 flex-1 min-w-0">
                                                                <Input 
                                                                    className="h-6 text-xs bg-background/90 px-1.5 py-0 font-mono" 
                                                                    placeholder="user@kindle.com"
                                                                    value={kindleEmailInput}
                                                                    onChange={(e) => setKindleEmailInput(e.target.value)}
                                                                />
                                                                <Button size="sm" className="h-6 px-2 text-[10px] bg-emerald-600 hover:bg-emerald-500 text-white shrink-0 font-semibold" onClick={() => handleSaveKindleEmail(user.id)}>
                                                                    Save
                                                                </Button>
                                                                <Button size="sm" variant="ghost" className="h-6 px-1.5 text-[10px] shrink-0" onClick={() => setEditingKindleUserId(null)}>
                                                                    ✕
                                                                </Button>
                                                            </div>
                                                        ) : (
                                                            <div className="flex items-center gap-1 truncate flex-1">
                                                                <span className="text-muted-foreground shrink-0">Kindle:</span>
                                                                <span className="font-mono text-foreground truncate font-medium">{user.kindleEmail || "Not set"}</span>
                                                                <Button 
                                                                    variant="ghost" 
                                                                    size="icon" 
                                                                    className="h-5 w-5 text-muted-foreground hover:text-foreground shrink-0"
                                                                    onClick={() => {
                                                                        setEditingKindleUserId(user.id);
                                                                        setKindleEmailInput(user.kindleEmail || "");
                                                                    }}
                                                                    title="Edit Kindle Email"
                                                                >
                                                                    <Edit2 className="h-3 w-3" />
                                                                </Button>
                                                            </div>
                                                        )}
                                                    </div>

                                                    {/* PLEX LIBRARIES */}
                                                    <div className="flex items-center gap-1.5 truncate">
                                                        <Layers className={`h-3.5 w-3.5 shrink-0 ${hasSecurityLeak ? "text-red-700 dark:text-red-400" : "text-primary"}`} />
                                                        <span className="text-muted-foreground">Libraries:</span>
                                                        {hasSecurityLeak ? (
                                                            <span className="font-bold text-red-700 dark:text-red-400 truncate flex items-center gap-1">
                                                                {actualPlexShareCount} active on Plex (Security Leak)
                                                            </span>
                                                        ) : isInactive && !isAdmin ? (
                                                            <span className="text-muted-foreground truncate">
                                                                None (0 active - {user.status.toLowerCase()})
                                                            </span>
                                                        ) : (
                                                            <span className="font-semibold text-foreground truncate">
                                                                {userLibraryCount > 0 ? `${userLibraryCount} server libraries` : "None configured"}
                                                            </span>
                                                        )}
                                                    </div>

                                                    {/* JOINED & LAST LOGIN */}
                                                    <div className="flex items-center gap-1.5 flex-wrap sm:col-span-2 lg:col-span-1">
                                                        <Calendar className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                                                        <span className="text-muted-foreground">Joined:</span>
                                                        <span className="text-foreground">{format(new Date(user.createdAt), "MMM d, yyyy")}</span>
                                                        <span className="text-muted-foreground/70 mx-0.5">•</span>
                                                        <span className="text-muted-foreground">Last Login:</span>
                                                        <span 
                                                            className={user.lastLogin ? "text-foreground font-medium cursor-help" : "text-muted-foreground text-xs"}
                                                            title={user.lastLogin ? `Last active: ${format(new Date(user.lastLogin), "PPP p")}` : "Never active"}
                                                        >
                                                            {user.lastLogin ? format(new Date(user.lastLogin), "MMM d, yyyy") : "Never"}
                                                        </span>
                                                    </div>

                                                    {/* LAST PAID / PAYMENT SUMMARY */}
                                                    <div className="flex items-center gap-1.5 min-w-0 sm:col-span-2 lg:col-span-3 pt-1 border-t border-border/20">
                                                        <DollarSign className="h-3.5 w-3.5 text-emerald-700 dark:text-emerald-400 shrink-0" />
                                                        <span className="text-muted-foreground shrink-0 font-medium">Payment:</span>
                                                        {isAdmin ? (
                                                            <span className="text-muted-foreground text-xs">Exempt (Platform Administrator)</span>
                                                        ) : user.paymentTransactions && user.paymentTransactions.length > 0 ? (
                                                            <div className="flex items-center gap-2 flex-wrap min-w-0">
                                                                <span className="font-semibold text-emerald-700 dark:text-emerald-400">
                                                                    Last Paid: ${user.paymentTransactions[0].amount.toFixed(2)} ({user.paymentTransactions[0].provider})
                                                                </span>
                                                                <span className="text-muted-foreground text-[11px]">
                                                                    on {format(new Date(user.paymentTransactions[0].emailDate), "MMM d, yyyy")}
                                                                </span>
                                                                {user.paymentTransactions.length > 1 && (
                                                                    <Badge variant="outline" className="text-[10px] bg-emerald-500/10 text-emerald-800 dark:text-emerald-300 border-emerald-500/30 px-1.5 py-0 font-mono font-semibold" title={`All ${user.paymentTransactions.length} payments: ${user.paymentTransactions.map((p: any) => `$${p.amount.toFixed(2)} (${format(new Date(p.emailDate), "MMM d, yyyy")})`).join(", ")}`}>
                                                                        Total Paid: ${user.paymentTransactions.reduce((acc: number, p: any) => acc + (p.amount || 0), 0).toFixed(2)} ({user.paymentTransactions.length} payments)
                                                                    </Badge>
                                                                )}
                                                                {user.paymentTransactions[0].subscriptionPeriodGranted && (
                                                                    <span className="text-muted-foreground/80 text-[11px] truncate">
                                                                        • {user.paymentTransactions[0].subscriptionPeriodGranted}
                                                                    </span>
                                                                )}
                                                            </div>
                                                        ) : (
                                                            <span className="text-muted-foreground text-xs">No payments recorded</span>
                                                        )}
                                                    </div>

                                                    {/* SUBSCRIPTION RENEWAL & NEXT EMAIL REMINDER ROW */}
                                                    {(user.subscriptionEndsAt || user.trialEndsAt) && !isPending && !isAdmin && (
                                                        <div className="flex items-center gap-1.5 min-w-0 sm:col-span-2 lg:col-span-3 pt-1 border-t border-border/20">
                                                            <CalendarClock className="h-3.5 w-3.5 text-blue-700 dark:text-blue-400 shrink-0" />
                                                            <span className="text-muted-foreground shrink-0 font-medium">Renewal Notice:</span>
                                                            <div className="flex items-center gap-2 flex-wrap min-w-0 text-xs">
                                                                {reminderInfo.status === "paid" ? (
                                                                    <>
                                                                        <span className="font-semibold text-emerald-700 dark:text-emerald-400 flex items-center gap-1">
                                                                            <CheckCircle2 className="h-3 w-3" /> {reminderInfo.label}
                                                                        </span>
                                                                        <span className="text-muted-foreground text-[11px] truncate">
                                                                            • {reminderInfo.details}
                                                                        </span>
                                                                    </>
                                                                ) : reminderInfo.status === "due_today" ? (
                                                                    <>
                                                                        <span className="font-bold text-amber-800 dark:text-amber-300 flex items-center gap-1">
                                                                            <BellRing className="h-3 w-3" /> {reminderInfo.label}
                                                                        </span>
                                                                        <span className="text-amber-900/80 dark:text-amber-200/80 text-[11px]">
                                                                            • Dispatches on next hourly background check
                                                                        </span>
                                                                    </>
                                                                ) : reminderInfo.status === "scheduled" ? (
                                                                    <>
                                                                        <span className="font-semibold text-blue-800 dark:text-blue-300 flex items-center gap-1">
                                                                            <BellRing className="h-3 w-3" /> Next Email: {reminderInfo.label}
                                                                        </span>
                                                                        <span className="text-muted-foreground text-[11px]">
                                                                            ({reminderInfo.daysRemaining} days until {reminderInfo.cadence === "YEARLY" ? "annual" : "monthly"} renewal)
                                                                        </span>
                                                                        {reminderInfo.sentMilestones.length > 0 && (
                                                                            <Badge variant="outline" className="text-[9px] bg-muted/30 text-muted-foreground border-border/30 px-1 py-0 font-mono">
                                                                                Sent: {reminderInfo.sentMilestones.join(", ")}
                                                                            </Badge>
                                                                        )}
                                                                    </>
                                                                ) : reminderInfo.status === "all_sent" ? (
                                                                    <>
                                                                        <span className="font-medium text-muted-foreground flex items-center gap-1">
                                                                            <Check className="h-3 w-3" /> {reminderInfo.label}
                                                                        </span>
                                                                        {reminderInfo.sentMilestones.length > 0 && (
                                                                            <Badge variant="outline" className="text-[9px] bg-muted/30 text-muted-foreground border-border/30 px-1 py-0 font-mono">
                                                                                Sent: {reminderInfo.sentMilestones.join(", ")}
                                                                            </Badge>
                                                                        )}
                                                                    </>
                                                                ) : (
                                                                    <span className="text-muted-foreground text-xs">{reminderInfo.label}</span>
                                                                )}
                                                            </div>
                                                        </div>
                                                    )}

                                                    {/* ACTIVE ADD-ONS ROW */}
                                                    <div className="flex items-center gap-1.5 min-w-0 sm:col-span-2 lg:col-span-3 pt-1 border-t border-border/20">
                                                        <Zap className="h-3.5 w-3.5 text-amber-700 dark:text-amber-400 shrink-0" />
                                                        <span className="text-muted-foreground shrink-0 font-medium">Add-ons:</span>
                                                        {(() => {
                                                            let userAddonList: string[] = [];
                                                            try {
                                                                if (user.enabledAddons) userAddonList = JSON.parse(user.enabledAddons);
                                                            } catch {}
                                                            if (userAddonList.length === 0) {
                                                                return <span className="text-muted-foreground text-xs">None enabled</span>;
                                                            }
                                                            return (
                                                                <div className="flex items-center gap-1.5 flex-wrap min-w-0">
                                                                    {userAddonList.map((addonId: string) => {
                                                                        const catalogItem = adminAddonsCatalog.find((a: any) => a.id === addonId);
                                                                        return (
                                                                            <Badge key={addonId} variant="outline" className="text-[10px] bg-amber-500/10 text-amber-800 dark:text-amber-300 border-amber-500/30 px-1.5 py-0 font-medium">
                                                                                {catalogItem?.name || addonId}
                                                                            </Badge>
                                                                        );
                                                                    })}
                                                                </div>
                                                            );
                                                        })()}
                                                    </div>
                                                </div>

                                                {/* BOTTOM ROW: ACTIONS TOOLBAR */}
                                                <div className="flex flex-wrap items-center justify-between gap-2 pt-1 border-t border-border/30">
                                                    <div className="flex flex-wrap items-center gap-2">
                                                        {/* PLEX LIBRARIES BUTTON */}
                                                        <Button 
                                                            size="sm" 
                                                            variant="outline" 
                                                            className={`h-8 px-2.5 text-xs font-semibold gap-1.5 transition-all active:scale-95 ${
                                                                hasSecurityLeak 
                                                                    ? "border-red-500/60 text-red-700 dark:text-red-400 hover:bg-red-500/20 hover:border-red-500 font-bold" 
                                                                    : "border-primary/40 hover:border-primary hover:bg-primary/10"
                                                            }`}
                                                            onClick={() => handleOpenLibrariesModal(user)}
                                                            title="Manage Shared Plex Libraries"
                                                        >
                                                            {hasSecurityLeak ? (
                                                                <ShieldAlert className="h-3.5 w-3.5 text-red-700 dark:text-red-400 animate-pulse" />
                                                            ) : (
                                                                <Layers className="h-3.5 w-3.5 text-primary" />
                                                            )}
                                                            Manage Libraries ({userLibraryCount})
                                                        </Button>

                                                        {/* TRIAL / SUBSCRIPTION TIMER BUTTON */}
                                                        {!isAdmin && (
                                                            <Button 
                                                                size="sm" 
                                                                variant="outline" 
                                                                className="h-8 px-2.5 text-xs font-semibold gap-1.5 border-blue-500/40 text-blue-700 dark:text-blue-400 hover:bg-blue-500/10 hover:border-blue-500 transition-all active:scale-95"
                                                                onClick={() => {
                                                                    setSubModalUser(user);
                                                                    setShowCustomTrialScreen(false);
                                                                    setCustomTrialDaysInput(paymentSettings.defaultTrialDays || 7);
                                                                    setSubSuccessMsg("");
                                                                    setSubErrMsg("");
                                                                }}
                                                                title="Adjust Trial or Subscription Period"
                                                            >
                                                                <Timer className="h-3.5 w-3.5 text-blue-700 dark:text-blue-400" />
                                                                Access & Timer
                                                            </Button>
                                                        )}

                                                        {/* VIEW AS USER (IMPERSONATE) BUTTON */}
                                                        <Button 
                                                            size="sm" 
                                                            variant="outline" 
                                                            className="h-8 px-2.5 text-xs font-semibold gap-1.5 border-amber-500/40 text-amber-800 dark:text-amber-300 hover:bg-amber-500/15 hover:border-amber-500 transition-all active:scale-95"
                                                            onClick={() => handleImpersonateUser(user.id, user.username)}
                                                            title={`View Site As ${user.username}`}
                                                            disabled={impersonatingUserId === user.id}
                                                        >
                                                            {impersonatingUserId === user.id ? (
                                                                <Loader2 className="h-3.5 w-3.5 animate-spin text-amber-700 dark:text-amber-400" />
                                                            ) : (
                                                                <Eye className="h-3.5 w-3.5 text-amber-700 dark:text-amber-400" />
                                                            )}
                                                            View As
                                                        </Button>

                                                        {/* CREDIT REFERRAL BUTTON */}
                                                        {!isAdmin && (
                                                            <Button 
                                                                size="sm" 
                                                                variant="outline" 
                                                                className="h-8 px-2.5 text-xs font-semibold gap-1.5 border-amber-500/40 text-amber-800 dark:text-amber-300 hover:bg-amber-500/15 hover:border-amber-500 transition-all active:scale-95"
                                                                onClick={() => handleOpenCreditReferralModal(user)}
                                                                title="Credit this member for a referral or assign who invited them"
                                                            >
                                                                <Gift className="h-3.5 w-3.5 text-amber-700 dark:text-amber-400" />
                                                                Credit Referral
                                                            </Button>
                                                        )}

                                                        {/* SEND RENEWAL REMINDER BUTTON */}
                                                        {!isAdmin && user.status === "APPROVED" && user.subscriptionEndsAt && (
                                                            <Button 
                                                                size="sm" 
                                                                variant="outline" 
                                                                className="h-8 px-2 text-xs font-semibold gap-1 border-emerald-500/40 text-emerald-800 dark:text-emerald-300 hover:bg-emerald-500/15 hover:border-emerald-500 transition-all active:scale-95"
                                                                onClick={() => handleSendRenewalReminder(user.id)}
                                                                title="Send annual renewal & payment reminder email with referral discounts"
                                                                disabled={sendingReminderUserId === user.id}
                                                            >
                                                                {sendingReminderUserId === user.id ? (
                                                                    <Loader2 className="h-3.5 w-3.5 animate-spin text-emerald-700 dark:text-emerald-400" />
                                                                ) : (
                                                                    <Send className="h-3 w-3 text-emerald-700 dark:text-emerald-400" />
                                                                )}
                                                                Renewal Notice
                                                            </Button>
                                                        )}
                                                    </div>

                                                    <div className="flex flex-wrap items-center gap-2">
                                                        {/* MEMBERSHIP TIER SELECTOR */}
                                                        {isAdmin ? (
                                                            <div className="h-8 px-3 rounded-md bg-sky-500/10 border border-sky-500/30 flex items-center gap-1.5 text-xs font-semibold text-sky-800 dark:text-sky-300" title="Platform Administrators have permanent full access and do not have member tiers">
                                                                <Shield className="h-3.5 w-3.5 text-sky-700 dark:text-sky-400" />
                                                                Permanent Admin
                                                            </div>
                                                        ) : (
                                                            <Select value={user.membershipTier || "STANDARD"} onValueChange={(val) => handleMembershipTierChange(user.id, val)}>
                                                                <SelectTrigger className="h-8 text-xs w-44 bg-background/80 border-border/60 font-semibold" title="Membership Plan Tier">
                                                                    <SelectValue />
                                                                </SelectTrigger>
                                                                <SelectContent>
                                                                    <SelectItem value="STANDARD">⭐ Tier 1: Regular Member</SelectItem>
                                                                    <SelectItem value="TIER_2_VIP">🛡️ Tier 2: Managed Support</SelectItem>
                                                                    <SelectItem value="TRIAL">⏱️ Trial Pass</SelectItem>
                                                                </SelectContent>
                                                            </Select>
                                                        )}

                                                        {/* ROLE SELECTOR */}
                                                        <Select value={user.role} onValueChange={(val) => handleRoleChange(user.id, val)}>
                                                            <SelectTrigger className="h-8 text-xs w-28 bg-background/80 border-border/60 font-semibold" title="User Permission Role">
                                                                <SelectValue />
                                                            </SelectTrigger>
                                                            <SelectContent>
                                                                <SelectItem value="ADMIN">Admin</SelectItem>
                                                                <SelectItem value="SUPER_USER">Super User</SelectItem>
                                                                <SelectItem value="USER">User</SelectItem>
                                                            </SelectContent>
                                                        </Select>

                                                        {/* APPROVE / REJECT */}
                                                        {isPending ? (
                                                            <>
                                                                <Button size="sm" variant="default" className="h-8 px-2.5 bg-emerald-600 hover:bg-emerald-500 text-white gap-1 text-xs font-semibold transition-all hover:ring-2 hover:ring-emerald-400/40 active:scale-95" onClick={() => handleApprove(user.id)}>
                                                                    <CheckCircle2 className="h-3.5 w-3.5" /> Approve
                                                                </Button>
                                                                <Button size="sm" variant="outline" className="h-8 px-2.5 text-red-700 dark:text-red-400 border-red-500/40 dark:border-red-800/40 hover:bg-red-500/10 dark:hover:bg-red-950/40 gap-1 text-xs font-semibold transition-all hover:ring-2 hover:ring-red-500/40 active:scale-95" onClick={() => handleReject(user.id)}>
                                                                    <XCircle className="h-3.5 w-3.5" /> Reject
                                                                </Button>
                                                            </>
                                                        ) : isRejected ? (
                                                            <Button size="sm" variant="outline" className="h-8 px-2.5 text-emerald-700 dark:text-emerald-400 border-emerald-500/40 dark:border-emerald-800/40 hover:bg-emerald-500/10 dark:hover:bg-emerald-950/40 gap-1 text-xs font-semibold transition-all hover:ring-2 hover:ring-emerald-400/40 active:scale-95" onClick={() => handleApprove(user.id)}>
                                                                <CheckCircle2 className="h-3.5 w-3.5" /> Approve
                                                            </Button>
                                                        ) : null}

                                                        {/* ADMIN RESET PASSWORD BUTTON */}
                                                        <Button 
                                                            size="sm" 
                                                            variant="outline" 
                                                            className="h-8 px-2 text-xs text-amber-500 border-amber-500/40 hover:bg-amber-500/10 gap-1 font-semibold transition-all hover:ring-2 hover:ring-amber-500/40 active:scale-95"
                                                            onClick={() => {
                                                                setResetModalUserId(user.id);
                                                                setAdminResetMsg("");
                                                                setAdminResetErr("");
                                                            }}
                                                            title="Reset User Password"
                                                        >
                                                            <KeyRound className="h-3.5 w-3.5" />
                                                        </Button>

                                                        {/* DELETE USER BUTTON */}
                                                        <Button 
                                                            size="icon" 
                                                            variant="ghost" 
                                                            className="h-8 w-8 text-red-700 dark:text-red-400 hover:text-red-800 dark:hover:text-red-300 hover:bg-red-500/10 dark:hover:bg-red-950/40 transition-all hover:ring-2 hover:ring-red-500/40 active:scale-95" 
                                                            onClick={() => handleDelete(user.id)} 
                                                            title="Delete User"
                                                        >
                                                            <Trash2 className="h-4 w-4" />
                                                        </Button>
                                                    </div>
                                                </div>
                                            </div>
                                        );
                                    })
                                )}
                            </div>
                        </CardContent>
                    </Card>
                </TabsContent>

                {/* ========================================================================= */}
                {/* TAB 2: REFERRALS & LEADERBOARD */}
                {/* ========================================================================= */}
                <TabsContent value="referrals" className="space-y-6 animate-in fade-in-50 duration-200">
                    <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
                        <Card className="border-border/50 bg-card/95 dark:bg-[#121218]/80 backdrop-blur-md">
                            <CardContent className="pt-6">
                                <div className="flex items-center justify-between">
                                    <div className="space-y-1">
                                        <p className="text-xs text-muted-foreground font-semibold uppercase tracking-wider">Total Referred</p>
                                        <p className="text-2xl font-black text-foreground tabular-nums">{referralStats?.totalReferred ?? 0}</p>
                                    </div>
                                    <div className="p-3 bg-sky-500/10 border border-sky-500/20 rounded-xl text-sky-700 dark:text-sky-400">
                                        <Users className="h-6 w-6" />
                                    </div>
                                </div>
                            </CardContent>
                        </Card>

                        <Card className="border-border/50 bg-card/95 dark:bg-[#121218]/80 backdrop-blur-md">
                            <CardContent className="pt-6">
                                <div className="flex items-center justify-between">
                                    <div className="space-y-1">
                                        <p className="text-xs text-muted-foreground font-semibold uppercase tracking-wider">Active Trials</p>
                                        <p className="text-2xl font-black text-blue-700 dark:text-blue-400">{referralStats?.totalTrials ?? 0}</p>
                                    </div>
                                    <div className="p-3 bg-blue-500/10 border border-blue-500/20 rounded-xl text-blue-700 dark:text-blue-400">
                                        <Timer className="h-6 w-6" />
                                    </div>
                                </div>
                            </CardContent>
                        </Card>

                        <Card className="border-border/50 bg-card/95 dark:bg-[#121218]/80 backdrop-blur-md">
                            <CardContent className="pt-6">
                                <div className="flex items-center justify-between">
                                    <div className="space-y-1">
                                        <p className="text-xs text-muted-foreground font-semibold uppercase tracking-wider">Paid Conversions</p>
                                        <p className="text-2xl font-black text-emerald-700 dark:text-emerald-400">{referralStats?.totalConversions ?? 0}</p>
                                    </div>
                                    <div className="p-3 bg-emerald-500/10 border border-emerald-500/20 rounded-xl text-emerald-700 dark:text-emerald-400">
                                        <DollarSign className="h-6 w-6" />
                                    </div>
                                </div>
                            </CardContent>
                        </Card>

                        <Card className="border-border/50 bg-card/95 dark:bg-[#121218]/80 backdrop-blur-md">
                            <CardContent className="pt-6">
                                <div className="flex items-center justify-between">
                                    <div className="space-y-1">
                                        <p className="text-xs text-muted-foreground font-semibold uppercase tracking-wider">Conversion Rate</p>
                                        <p className="text-2xl font-black text-amber-700 dark:text-amber-400">
                                            {referralStats?.totalReferred ? `${Math.round((referralStats.totalConversions / referralStats.totalReferred) * 100)}%` : "0%"}
                                        </p>
                                    </div>
                                    <div className="p-3 bg-amber-500/10 border border-amber-500/20 rounded-xl text-amber-700 dark:text-amber-400">
                                        <Trophy className="h-6 w-6" />
                                    </div>
                                </div>
                            </CardContent>
                        </Card>
                    </div>

                    {/* TOP REFERRERS LEADERBOARD */}
                    <Card className="border-border/50 bg-card/95 dark:bg-[#121218]/80 backdrop-blur-md">
                        <CardHeader className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                            <div>
                                <CardTitle className="flex items-center gap-2 text-lg font-bold">
                                    <Trophy className="h-5 w-5 text-amber-700 dark:text-amber-400" /> Member Referral Leaderboard
                                </CardTitle>
                                <CardDescription>Track which members bring the most friends and successful conversions to your server.</CardDescription>
                            </div>
                            <Button 
                                size="sm" 
                                className="bg-primary hover:bg-primary/90 text-primary-foreground font-bold gap-1.5 text-xs shadow-sm shrink-0 active:scale-95"
                                onClick={() => handleOpenCreditReferralModal()}
                            >
                                <Gift className="h-4 w-4" /> Credit Member Referral
                            </Button>
                        </CardHeader>
                        <CardContent>
                            {loadingReferrals ? (
                                <div className="p-8 text-center text-sm text-muted-foreground flex items-center justify-center gap-2">
                                    <Loader2 className="h-5 w-5 animate-spin text-primary" /> Loading referral leaderboard...
                                </div>
                            ) : !referralStats?.leaderboard || referralStats.leaderboard.length === 0 ? (
                                <div className="p-8 text-center text-sm text-muted-foreground border border-dashed border-border/40 rounded-xl">
                                    No referrals registered yet. Share invite links from user profiles to start tracking referrals.
                                </div>
                            ) : (
                                <div className="overflow-x-auto">
                                    <table className="w-full text-xs text-left">
                                        <thead className="text-[11px] text-muted-foreground uppercase border-b border-border/40 bg-muted/20">
                                            <tr>
                                                <th className="py-3 px-4">Rank</th>
                                                <th className="py-3 px-4">Member</th>
                                                <th className="py-3 px-4 text-center">Friends Invited</th>
                                                <th className="py-3 px-4 text-center">Active Trials</th>
                                                <th className="py-3 px-4 text-center">Conversions</th>
                                                <th className="py-3 px-4 text-right">Conversion Rate</th>
                                            </tr>
                                        </thead>
                                        <tbody className="divide-y divide-border/20">
                                            {referralStats.leaderboard.map((ref: any, idx: number) => {
                                                const rate = ref.totalReferrals > 0 ? Math.round((ref.conversions / ref.totalReferrals) * 100) : 0;
                                                return (
                                                    <tr key={idx} className="hover:bg-accent dark:hover:bg-white/[0.02] transition-colors">
                                                        <td className="py-3.5 px-4 font-bold">
                                                            {idx === 0 ? "🥇 #1" : idx === 1 ? "🥈 #2" : idx === 2 ? "🥉 #3" : `#${idx + 1}`}
                                                        </td>
                                                        <td className="py-3.5 px-4 font-bold text-foreground">
                                                            @{ref.username}
                                                        </td>
                                                        <td className="py-3.5 px-4 text-center font-semibold">
                                                            {ref.totalReferrals}
                                                        </td>
                                                        <td className="py-3.5 px-4 text-center font-semibold text-blue-700 dark:text-blue-400">
                                                            {ref.trials}
                                                        </td>
                                                        <td className="py-3.5 px-4 text-center font-bold text-emerald-700 dark:text-emerald-400">
                                                            {ref.conversions}
                                                        </td>
                                                        <td className="py-3.5 px-4 text-right font-bold text-amber-700 dark:text-amber-400">
                                                            {rate}%
                                                        </td>
                                                    </tr>
                                                );
                                            })}
                                        </tbody>
                                    </table>
                                </div>
                            )}
                        </CardContent>
                    </Card>
                </TabsContent>

                {/* ========================================================================= */}
                {/* TAB 3: PAYMENT & ONBOARDING SETTINGS */}
                {/* ========================================================================= */}
                <TabsContent value="onboarding" className="space-y-6 animate-in fade-in-50 duration-200">
                    <Card className={`transition-all duration-300 bg-card/95 dark:bg-[#121218]/80 backdrop-blur-md ${hasUnsavedChanges ? "border-2 border-amber-500/70 shadow-[0_0_20px_rgba(245,158,11,0.2)]" : "border-border/50"}`}>
                        <CardHeader>
                            <CardTitle className="flex items-center gap-2 text-lg font-bold">
                                <Sparkles className="h-5 w-5 text-emerald-700 dark:text-emerald-400" /> Wizarr-Style Onboarding, Trials & Prorated Yearly Billing
                                {hasUnsavedChanges && (
                                    <Badge variant="outline" className="text-[10px] bg-amber-500/10 text-amber-700 dark:text-amber-400 border-amber-500/30 font-medium ml-2 animate-in fade-in">
                                        ● Unsaved Changes
                                    </Badge>
                                )}
                            </CardTitle>
                            <CardDescription>
                                Configure custom trial days, yearly/monthly subscription pricing, annual January 1st proration, and payment gateways.
                            </CardDescription>
                        </CardHeader>
                        <CardContent>
                            <form onSubmit={handleSaveOnboardingSettings} className="space-y-6">
                                {settingsSuccessMsg && (
                                    <div className="text-xs text-emerald-700 dark:text-emerald-400 bg-emerald-500/10 dark:bg-emerald-950/40 border border-emerald-500/40 dark:border-emerald-800/40 p-3 rounded-lg flex items-center gap-2">
                                        <CheckCircle2 className="h-4 w-4 shrink-0" />
                                        <span>{settingsSuccessMsg}</span>
                                    </div>
                                )}
                                {settingsErrMsg && (
                                    <div className="text-xs text-red-700 dark:text-red-400 bg-red-500/10 dark:bg-red-950/40 border border-red-500/40 dark:border-red-800/40 p-3 rounded-lg flex items-center gap-2">
                                        <XCircle className="h-4 w-4 shrink-0" />
                                        <span>{settingsErrMsg}</span>
                                    </div>
                                )}

                                {/* PRICING & TRIAL SETTINGS */}
                                <div className="p-4 rounded-2xl bg-muted/50 dark:bg-white/[0.02] border border-border/70 dark:border-white/[0.06] space-y-4">
                                    <div className="flex items-center gap-2 text-xs font-bold uppercase tracking-wider text-primary">
                                        <Calculator className="h-4 w-4" />
                                        <span>Subscription & Trial Customization</span>
                                    </div>

                                    <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-4">
                                        <div className="space-y-1.5">
                                            <Label className="text-xs font-semibold">Free Trial (Days)</Label>
                                            <Input 
                                                type="number"
                                                min="1"
                                                max="365"
                                                value={paymentSettings.defaultTrialDays}
                                                onChange={(e) => setPaymentSettings({ ...paymentSettings, defaultTrialDays: parseInt(e.target.value, 10) || 14 })}
                                                className="bg-background/60 font-mono"
                                                required
                                            />
                                            <p className="text-[11px] text-muted-foreground">Standard time-limited trial pass.</p>
                                        </div>

                                        <div className="space-y-1.5">
                                            <div className="flex items-center justify-between">
                                                <Label className="text-xs font-semibold">Tier 1 Annual ($)</Label>
                                                <Badge variant="outline" className="text-[9px] px-1 py-0 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400 border-emerald-500/30">Regular Yearly</Badge>
                                            </div>
                                            <div className="relative">
                                                <DollarSign className="absolute left-3 top-2.5 h-4 w-4 text-muted-foreground" />
                                                <Input 
                                                    type="number"
                                                    min="0"
                                                    step="1"
                                                    value={paymentSettings.yearlyPrice}
                                                    onChange={(e) => {
                                                        const y = parseFloat(e.target.value) || 0;
                                                        setPaymentSettings({ ...paymentSettings, yearlyPrice: y, subscriptionPrice: `$${y} / year` });
                                                    }}
                                                    className="pl-9 bg-background/60 font-mono"
                                                    required
                                                />
                                            </div>
                                            <p className="text-[11px] text-muted-foreground">Standard annual rate.</p>
                                        </div>

                                        <div className="space-y-1.5">
                                            <div className="flex items-center justify-between">
                                                <Label className="text-xs font-semibold">Tier 1 Monthly ($)</Label>
                                                <Badge variant="outline" className="text-[9px] px-1 py-0 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400 border-emerald-500/30">Regular Monthly</Badge>
                                            </div>
                                            <div className="relative">
                                                <DollarSign className="absolute left-3 top-2.5 h-4 w-4 text-muted-foreground" />
                                                <Input 
                                                    type="number"
                                                    min="0"
                                                    step="0.5"
                                                    value={paymentSettings.monthlyPrice}
                                                    onChange={(e) => {
                                                        const m = parseFloat(e.target.value) || 0;
                                                        setPaymentSettings({ ...paymentSettings, monthlyPrice: m });
                                                    }}
                                                    className="pl-9 bg-background/60 font-mono"
                                                    required
                                                />
                                            </div>
                                            <p className="text-[11px] text-muted-foreground">Manual monthly rate.</p>
                                        </div>

                                        <div className="space-y-1.5">
                                            <div className="flex items-center justify-between">
                                                <Label className="text-xs font-semibold">Tier 2 Annual ($)</Label>
                                                <Badge variant="outline" className="text-[9px] px-1 py-0 bg-amber-500/10 text-amber-700 dark:text-amber-400 border-amber-500/30">Managed Yearly</Badge>
                                            </div>
                                            <div className="relative">
                                                <DollarSign className="absolute left-3 top-2.5 h-4 w-4 text-muted-foreground" />
                                                <Input 
                                                    type="number"
                                                    min="0"
                                                    step="1"
                                                    value={paymentSettings.tier2YearlyPrice ?? 240}
                                                    onChange={(e) => {
                                                        const y = parseFloat(e.target.value) || 0;
                                                        setPaymentSettings({ ...paymentSettings, tier2YearlyPrice: y });
                                                    }}
                                                    className="pl-9 bg-background/60 font-mono"
                                                    required
                                                />
                                            </div>
                                            <p className="text-[11px] text-muted-foreground">Needy annual rate.</p>
                                        </div>

                                        <div className="space-y-1.5">
                                            <div className="flex items-center justify-between">
                                                <Label className="text-xs font-semibold">Tier 2 Monthly ($)</Label>
                                                <Badge variant="outline" className="text-[9px] px-1 py-0 bg-amber-500/10 text-amber-700 dark:text-amber-400 border-amber-500/30">Managed Monthly</Badge>
                                            </div>
                                            <div className="relative">
                                                <DollarSign className="absolute left-3 top-2.5 h-4 w-4 text-muted-foreground" />
                                                <Input 
                                                    type="number"
                                                    min="0"
                                                    step="0.5"
                                                    value={paymentSettings.tier2MonthlyPrice ?? 25}
                                                    onChange={(e) => {
                                                        const m = parseFloat(e.target.value) || 0;
                                                        setPaymentSettings({ ...paymentSettings, tier2MonthlyPrice: m });
                                                    }}
                                                    className="pl-9 bg-background/60 font-mono"
                                                    required
                                                />
                                            </div>
                                            <p className="text-[11px] text-muted-foreground">Needy monthly rate.</p>
                                        </div>
                                    </div>

                                    {/* ANNUAL RENEWAL DATE CONFIG */}
                                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 pt-2 border-t border-border/30">
                                        <div className="space-y-1.5">
                                            <Label className="text-xs font-semibold">Annual Billing Renewal Date</Label>
                                            <div className="grid grid-cols-2 gap-2">
                                                <Select 
                                                    value={String(paymentSettings.renewalMonth)} 
                                                    onValueChange={(val) => setPaymentSettings({ ...paymentSettings, renewalMonth: parseInt(val, 10) })}
                                                >
                                                    <SelectTrigger className="bg-background/80 text-xs"><SelectValue placeholder="Month" /></SelectTrigger>
                                                    <SelectContent>
                                                        <SelectItem value="1">January</SelectItem>
                                                        <SelectItem value="2">February</SelectItem>
                                                        <SelectItem value="3">March</SelectItem>
                                                        <SelectItem value="4">April</SelectItem>
                                                        <SelectItem value="5">May</SelectItem>
                                                        <SelectItem value="6">June</SelectItem>
                                                        <SelectItem value="7">July</SelectItem>
                                                        <SelectItem value="8">August</SelectItem>
                                                        <SelectItem value="9">September</SelectItem>
                                                        <SelectItem value="10">October</SelectItem>
                                                        <SelectItem value="11">November</SelectItem>
                                                        <SelectItem value="12">December</SelectItem>
                                                    </SelectContent>
                                                </Select>

                                                <Select 
                                                    value={String(paymentSettings.renewalDay)} 
                                                    onValueChange={(val) => setPaymentSettings({ ...paymentSettings, renewalDay: parseInt(val, 10) })}
                                                >
                                                    <SelectTrigger className="bg-background/80 text-xs"><SelectValue placeholder="Day" /></SelectTrigger>
                                                    <SelectContent>
                                                        <SelectItem value="1">1st of the month</SelectItem>
                                                        <SelectItem value="15">15th of the month</SelectItem>
                                                        <SelectItem value="28">28th of the month</SelectItem>
                                                    </SelectContent>
                                                </Select>
                                            </div>
                                            <p className="text-[11px] text-muted-foreground">Default: Yearly payments renew on January 1st.</p>
                                        </div>

                                        <div className="space-y-1.5">
                                            <Label className="text-xs font-semibold">Subscription Display Label</Label>
                                            <Input 
                                                placeholder="e.g. $180 / year ($15/mo)"
                                                value={paymentSettings.subscriptionPrice}
                                                onChange={(e) => setPaymentSettings({ ...paymentSettings, subscriptionPrice: e.target.value })}
                                                className="bg-background/60 text-xs"
                                            />
                                            <p className="text-[11px] text-muted-foreground">Rendered on user paywalls and cards.</p>
                                        </div>
                                    </div>
                                </div>

                                {/* LIVE PRORATED CALCULATION PREVIEW BOX */}
                                <div className="p-4 rounded-2xl bg-gradient-to-r from-emerald-500/10 dark:from-emerald-950/30 via-emerald-500/10 dark:via-emerald-900/20 to-transparent border border-emerald-500/30 space-y-3">
                                    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                                        <div className="flex items-center gap-2 text-xs font-bold text-emerald-700 dark:text-emerald-400 uppercase tracking-wider">
                                            <Sparkles className="h-4 w-4" />
                                            <span>Live Prorated Billing Calculation Preview</span>
                                        </div>
                                        <div className="flex items-center gap-1.5">
                                            <Badge variant="outline" className="bg-amber-500/10 text-amber-800 dark:text-amber-300 border-amber-500/30 text-[10px]">
                                                Tier 1 Conversion Default
                                            </Badge>
                                            <Badge variant="outline" className="bg-emerald-500/20 text-emerald-800 dark:text-emerald-300 border-emerald-500/40 text-[10px]">
                                                Dynamic Engine
                                            </Badge>
                                        </div>
                                    </div>

                                    <div className="text-xs space-y-2 text-muted-foreground">
                                        <p>
                                            If a prospective user signs up today (<strong className="text-foreground">{format(new Date(), "MMM d, yyyy")}</strong>) with a <strong className="text-foreground">{paymentSettings.defaultTrialDays}-day trial</strong> (free through <strong className="text-foreground">{format(new Date(liveProrated.trialEndDate), "MMM d, yyyy")}</strong>):
                                        </p>
                                        
                                        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                                            {/* YEARLY PRORATED PREVIEW */}
                                            <div className="p-3 rounded-xl bg-background/70 border border-emerald-500/30 space-y-1.5 text-xs">
                                                <div className="flex items-center justify-between">
                                                    <span className="text-emerald-700 dark:text-emerald-400 font-bold uppercase text-[10px] tracking-wider flex items-center gap-1">
                                                        <Calendar className="h-3 w-3" /> Annual Plan (Prorated)
                                                    </span>
                                                    <Badge variant="outline" className="text-[9px] bg-emerald-500/15 text-emerald-800 dark:text-emerald-300 border-emerald-500/30">
                                                        Tier 1 (${liveProrated.yearlyRate}/yr)
                                                    </Badge>
                                                </div>
                                                <div>
                                                    <span className="text-muted-foreground block text-[10px] uppercase font-semibold">Due at Trial End (Remainder of {liveProrated.trialEndYear}):</span>
                                                    <span className="text-emerald-700 dark:text-emerald-400 font-black text-base">
                                                        ${liveProrated.amountDueNow.toFixed(2)}
                                                    </span>
                                                </div>
                                                <div className="text-[11px] text-muted-foreground bg-muted/20 p-2 rounded-lg space-y-0.5 font-mono">
                                                    <div>• {liveProrated.daysRemainingInMonth} days in {liveProrated.trialEndMonthName}: <span className="text-foreground font-semibold">${liveProrated.proratedMonthAmount.toFixed(2)}</span> (${liveProrated.dailyRate.toFixed(2)}/day)</div>
                                                    <div>• {liveProrated.remainingMonthsCount} remaining full mos: <span className="text-foreground font-semibold">${(liveProrated.remainingMonthsCount * liveProrated.monthlyRate).toFixed(2)}</span> (${liveProrated.monthlyRate}/mo)</div>
                                                </div>
                                                <p className="text-[10px] text-muted-foreground pt-0.5">
                                                    Renews at <strong>${liveProrated.yearlyRate}/year</strong> on <strong>{liveProrated.nextRenewalDate}</strong>.
                                                </p>
                                            </div>

                                            {/* MONTHLY PRORATED PREVIEW */}
                                            <div className="p-3 rounded-xl bg-background/70 border border-sky-500/30 space-y-1.5 text-xs">
                                                <div className="flex items-center justify-between">
                                                    <span className="text-sky-700 dark:text-sky-400 font-bold uppercase text-[10px] tracking-wider flex items-center gap-1">
                                                        <CreditCard className="h-3 w-3" /> Monthly Plan (Prorated)
                                                    </span>
                                                    <Badge variant="outline" className="text-[9px] bg-sky-500/15 text-sky-800 dark:text-sky-300 border-sky-500/30">
                                                        Tier 1 (${liveProrated.standaloneMonthlyRate}/mo)
                                                    </Badge>
                                                </div>
                                                <div>
                                                    <span className="text-muted-foreground block text-[10px] uppercase font-semibold">1st Partial Month (Due {format(new Date(liveProrated.trialEndDate), "MMM d")}):</span>
                                                    <span className="text-sky-800 dark:text-sky-300 font-black text-base tabular-nums">
                                                        ${liveProrated.monthlyAmountDueNow.toFixed(2)}
                                                    </span>
                                                </div>
                                                <div className="text-[11px] text-muted-foreground bg-muted/20 p-2 rounded-lg space-y-0.5 font-mono">
                                                    <div>• {liveProrated.daysRemainingInMonth} remaining days in {liveProrated.trialEndMonthName} ({liveProrated.trialEndDay}–{liveProrated.daysInTrialEndMonth})</div>
                                                    <div>• Daily rate: <span className="text-foreground font-semibold">${liveProrated.monthlyDailyRate.toFixed(2)}/day</span> (${liveProrated.standaloneMonthlyRate} ÷ {liveProrated.daysInTrialEndMonth} days)</div>
                                                </div>
                                                <p className="text-[10px] text-muted-foreground pt-0.5">
                                                    Renews at standard rate <strong>${liveProrated.standaloneMonthlyRate}/month</strong> on <strong>{liveProrated.nextMonthlyRenewalDate}</strong>.
                                                </p>
                                            </div>
                                        </div>

                                        <div className="pt-1 text-[11px] text-muted-foreground/90 space-y-1">
                                            <p><strong>Annual Summary:</strong> "{liveProrated.breakdownSummary}"</p>
                                            <p><strong>Monthly Summary:</strong> "{liveProrated.monthlyBreakdownSummary}"</p>
                                        </div>
                                    </div>
                                </div>

                                {/* SUBSCRIPTION RENEWAL REMINDER TIMINGS & SCHEDULES */}
                                <div className="p-4 rounded-2xl bg-muted/50 dark:bg-white/[0.02] border border-border/70 dark:border-white/[0.06] space-y-5">
                                    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                                        <div className="flex items-center gap-2 text-xs font-bold uppercase tracking-wider text-amber-700 dark:text-amber-400">
                                            <CalendarClock className="h-4 w-4" />
                                            <span>Subscription Renewal Reminder Timings & Schedules</span>
                                        </div>
                                        <Badge variant="outline" className="bg-amber-500/10 text-amber-800 dark:text-amber-300 border-amber-500/30 text-[10px] w-fit">
                                            Hourly Auto-Check Engine
                                        </Badge>
                                    </div>

                                    <p className="text-xs text-muted-foreground leading-relaxed">
                                        Configure how far in advance automated renewal reminders are emailed to members before their subscription expires. 
                                        Separate schedules are enforced for Annual and Monthly memberships. Reminders check if payment was already made and will strictly never send to paid members.
                                    </p>

                                    <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
                                        {/* AREA 1: YEARLY SUBSCRIPTION REMINDER SCHEDULE */}
                                        <div className="p-4 rounded-xl bg-background/60 border border-amber-500/20 space-y-3.5">
                                            <div className="flex items-center justify-between">
                                                <div className="flex items-center gap-2">
                                                    <Calendar className="h-4 w-4 text-amber-700 dark:text-amber-400" />
                                                    <span className="text-sm font-bold text-foreground">Annual (Yearly) Schedule</span>
                                                </div>
                                                <Badge variant="outline" className="text-[10px] bg-amber-500/15 text-amber-800 dark:text-amber-300 border-amber-500/30 font-mono">
                                                    {parseReminderDays(paymentSettings.yearlyRenewalReminderDays, DEFAULT_YEARLY_REMINDER_DAYS).length} Milestone Notices
                                                </Badge>
                                            </div>
                                            <p className="text-[11px] text-muted-foreground">
                                                Advance notices sent before annual January 1st (or custom yearly) expiration date:
                                            </p>

                                            {/* Quick Toggle Pills */}
                                            <div className="space-y-1.5">
                                                <Label className="text-[11px] font-semibold text-muted-foreground">Quick Milestone Toggles:</Label>
                                                <div className="flex flex-wrap gap-1.5">
                                                    {[
                                                        { days: 60, label: "60d (2 Months)" },
                                                        { days: 45, label: "45d (1.5 Months)" },
                                                        { days: 30, label: "30d (1 Month)" },
                                                        { days: 14, label: "14d (2 Weeks)" },
                                                        { days: 7, label: "7d (1 Week)" },
                                                        { days: 3, label: "3 Days" },
                                                        { days: 1, label: "1 Day Before" },
                                                    ].map(item => {
                                                        const currentDays = parseReminderDays(paymentSettings.yearlyRenewalReminderDays, DEFAULT_YEARLY_REMINDER_DAYS);
                                                        const isSelected = currentDays.includes(item.days);
                                                        return (
                                                            <button
                                                                key={item.days}
                                                                type="button"
                                                                onClick={() => {
                                                                    const next = isSelected 
                                                                        ? currentDays.filter(d => d !== item.days)
                                                                        : [...currentDays, item.days];
                                                                    setPaymentSettings({
                                                                        ...paymentSettings,
                                                                        yearlyRenewalReminderDays: formatReminderDays(next)
                                                                    });
                                                                }}
                                                                className={`text-[11px] px-2.5 py-1 rounded-lg border font-medium transition-all ${
                                                                    isSelected
                                                                        ? "bg-amber-500/20 text-amber-800 dark:text-amber-300 border-amber-500/50 shadow-sm shadow-amber-500/10 font-bold"
                                                                        : "bg-muted/20 text-muted-foreground border-border/40 hover:bg-muted/40 hover:text-foreground"
                                                                }`}
                                                            >
                                                                {isSelected ? "✓ " : "+ "}{item.label}
                                                            </button>
                                                        );
                                                    })}
                                                </div>
                                            </div>

                                            {/* Custom Input */}
                                            <div className="space-y-1.5 pt-1">
                                                <Label className="text-xs font-semibold">Custom Advance Notice Days (Comma-separated)</Label>
                                                <Input
                                                    placeholder="e.g. 60, 30, 14, 3, 1"
                                                    value={paymentSettings.yearlyRenewalReminderDays || ""}
                                                    onChange={(e) => setPaymentSettings({ ...paymentSettings, yearlyRenewalReminderDays: e.target.value })}
                                                    className="bg-background/80 font-mono text-xs"
                                                />
                                                <p className="text-[11px] text-muted-foreground">
                                                    Sorted automatically: {parseReminderDays(paymentSettings.yearlyRenewalReminderDays, DEFAULT_YEARLY_REMINDER_DAYS).join("d → ")}d before expiry.
                                                </p>
                                            </div>

                                            {/* Sequential Visual Timeline */}
                                            <div className="p-2.5 rounded-lg bg-amber-500/10 dark:bg-amber-950/20 border border-amber-500/20 text-[11px] text-amber-900/90 dark:text-amber-200/90 font-mono flex items-center gap-1.5 flex-wrap">
                                                <span className="font-bold text-amber-700 dark:text-amber-400">📅 Yearly Timeline:</span>
                                                {parseReminderDays(paymentSettings.yearlyRenewalReminderDays, DEFAULT_YEARLY_REMINDER_DAYS).map((d, i, arr) => (
                                                    <span key={d} className="inline-flex items-center gap-1">
                                                        <span className="px-1.5 py-0.5 rounded bg-amber-500/20 text-amber-800 dark:text-amber-300 font-bold">{d}d</span>
                                                        {i < arr.length - 1 && <span className="text-amber-500/60">→</span>}
                                                    </span>
                                                ))}
                                                <span className="text-muted-foreground text-[10px] ml-auto">before renewal</span>
                                            </div>
                                        </div>

                                        {/* AREA 2: MONTHLY SUBSCRIPTION REMINDER SCHEDULE */}
                                        <div className="p-4 rounded-xl bg-background/60 border border-sky-500/20 space-y-3.5">
                                            <div className="flex items-center justify-between">
                                                <div className="flex items-center gap-2">
                                                    <CreditCard className="h-4 w-4 text-sky-700 dark:text-sky-400" />
                                                    <span className="text-sm font-bold text-foreground">Monthly Schedule</span>
                                                </div>
                                                <Badge variant="outline" className="text-[10px] bg-sky-500/15 text-sky-800 dark:text-sky-300 border-sky-500/30 font-mono tabular-nums">
                                                    {parseReminderDays(paymentSettings.monthlyRenewalReminderDays, DEFAULT_MONTHLY_REMINDER_DAYS).length} Milestone Notices
                                                </Badge>
                                            </div>
                                            <p className="text-[11px] text-muted-foreground">
                                                Advance notices sent before each monthly renewal date:
                                            </p>

                                            {/* Quick Toggle Pills */}
                                            <div className="space-y-1.5">
                                                <Label className="text-[11px] font-semibold text-muted-foreground">Quick Milestone Toggles:</Label>
                                                <div className="flex flex-wrap gap-1.5">
                                                    {[
                                                        { days: 14, label: "14d (2 Weeks)" },
                                                        { days: 10, label: "10 Days" },
                                                        { days: 7, label: "7d (1 Week)" },
                                                        { days: 5, label: "5 Days" },
                                                        { days: 3, label: "3 Days" },
                                                        { days: 2, label: "2 Days" },
                                                        { days: 1, label: "1 Day Before" },
                                                    ].map(item => {
                                                        const currentDays = parseReminderDays(paymentSettings.monthlyRenewalReminderDays, DEFAULT_MONTHLY_REMINDER_DAYS);
                                                        const isSelected = currentDays.includes(item.days);
                                                        return (
                                                            <button
                                                                key={item.days}
                                                                type="button"
                                                                onClick={() => {
                                                                    const next = isSelected 
                                                                        ? currentDays.filter(d => d !== item.days)
                                                                        : [...currentDays, item.days];
                                                                    setPaymentSettings({
                                                                        ...paymentSettings,
                                                                        monthlyRenewalReminderDays: formatReminderDays(next)
                                                                    });
                                                                }}
                                                                className={`text-[11px] px-2.5 py-1 rounded-lg border font-medium transition-all ${
                                                                    isSelected
                                                                        ? "bg-sky-500/20 text-sky-800 dark:text-sky-300 border-sky-500/50 shadow-sm font-bold"
                                                                        : "bg-muted/20 text-muted-foreground border-border/40 hover:bg-muted/40 hover:text-foreground"
                                                                }`}
                                                            >
                                                                {isSelected ? "✓ " : "+ "}{item.label}
                                                            </button>
                                                        );
                                                    })}
                                                </div>
                                            </div>

                                            {/* Custom Input */}
                                            <div className="space-y-1.5 pt-1">
                                                <Label className="text-xs font-semibold">Custom Advance Notice Days (Comma-separated)</Label>
                                                <Input
                                                    placeholder="e.g. 7, 3, 1"
                                                    value={paymentSettings.monthlyRenewalReminderDays || ""}
                                                    onChange={(e) => setPaymentSettings({ ...paymentSettings, monthlyRenewalReminderDays: e.target.value })}
                                                    className="bg-background/80 font-mono text-xs"
                                                />
                                                <p className="text-[11px] text-muted-foreground">
                                                    Sorted automatically: {parseReminderDays(paymentSettings.monthlyRenewalReminderDays, DEFAULT_MONTHLY_REMINDER_DAYS).join("d → ")}d before expiry.
                                                </p>
                                            </div>

                                            {/* Sequential Visual Timeline */}
                                            <div className="p-2.5 rounded-lg bg-sky-500/10 dark:bg-sky-950/20 border border-sky-500/20 text-[11px] text-sky-900/90 dark:text-sky-200/90 font-mono flex items-center gap-1.5 flex-wrap">
                                                <span className="font-bold text-sky-700 dark:text-sky-400">Monthly Timeline:</span>
                                                {parseReminderDays(paymentSettings.monthlyRenewalReminderDays, DEFAULT_MONTHLY_REMINDER_DAYS).map((d, i, arr) => (
                                                    <span key={d} className="inline-flex items-center gap-1">
                                                        <span className="px-1.5 py-0.5 rounded bg-sky-500/20 text-sky-800 dark:text-sky-300 font-bold">{d}d</span>
                                                        {i < arr.length - 1 && <span className="text-sky-500/60">→</span>}
                                                    </span>
                                                ))}
                                                <span className="text-muted-foreground text-[10px] ml-auto">before renewal</span>
                                            </div>
                                        </div>
                                    </div>

                                    {/* ALREADY PAID SAFETY GUARANTEE CALLOUT */}
                                    <div className="p-3 rounded-xl bg-emerald-500/10 dark:bg-emerald-950/20 border border-emerald-500/30 flex items-start gap-2.5 text-xs text-muted-foreground">
                                        <CheckCircle2 className="h-4 w-4 text-emerald-700 dark:text-emerald-400 shrink-0 mt-0.5" />
                                        <div className="space-y-0.5">
                                            <span className="font-semibold text-emerald-800 dark:text-emerald-300">Automatic Payment Verification Guard:</span>
                                            <p>
                                                When a subscriber makes their renewal payment or has an active payment transaction covering the upcoming cycle, renewal reminder emails are strictly suppressed. No reminder emails will be sent to members who have already paid.
                                            </p>
                                        </div>
                                    </div>
                                </div>

                                {/* PAYMENT GATEWAYS & HANDLES */}
                                <div className="p-4 rounded-2xl bg-muted/50 dark:bg-white/[0.02] border border-border/70 dark:border-white/[0.06] space-y-4">
                                    <div className="flex items-center gap-2 text-xs font-bold uppercase tracking-wider text-foreground">
                                        <CreditCard className="h-4 w-4 text-emerald-700 dark:text-emerald-400" />
                                        <span>Custom Payment Gateways & Handles</span>
                                    </div>

                                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                                        <div className="space-y-1.5">
                                            <Label className="text-xs font-semibold">PayPal Username or Me Link</Label>
                                            <Input 
                                                placeholder="e.g. paypal.me/YourUsername or admin@example.com"
                                                value={paymentSettings.paymentPaypal}
                                                onChange={(e) => setPaymentSettings({ ...paymentSettings, paymentPaypal: e.target.value })}
                                                className="bg-background/60 text-xs"
                                            />
                                        </div>

                                        <div className="space-y-1.5">
                                            <Label className="text-xs font-semibold">Venmo Handle</Label>
                                            <Input 
                                                placeholder="e.g. @YourVenmoHandle"
                                                value={paymentSettings.paymentVenmo}
                                                onChange={(e) => setPaymentSettings({ ...paymentSettings, paymentVenmo: e.target.value })}
                                                className="bg-background/60 text-xs"
                                            />
                                        </div>

                                        <div className="space-y-1.5">
                                            <Label className="text-xs font-semibold">CashApp Tag</Label>
                                            <Input 
                                                placeholder="e.g. $YourCashtag"
                                                value={paymentSettings.paymentCashApp}
                                                onChange={(e) => setPaymentSettings({ ...paymentSettings, paymentCashApp: e.target.value })}
                                                className="bg-background/60 text-xs"
                                            />
                                        </div>

                                        <div className="space-y-1.5">
                                            <Label className="text-xs font-semibold">Zelle Email or Phone</Label>
                                            <Input 
                                                placeholder="e.g. payments@example.com or (555) 123-4567"
                                                value={paymentSettings.paymentZelle}
                                                onChange={(e) => setPaymentSettings({ ...paymentSettings, paymentZelle: e.target.value })}
                                                className="bg-background/60 text-xs"
                                            />
                                        </div>

                                        <div className="space-y-1.5">
                                            <Label className="text-xs font-semibold">Discord Server Invite Link</Label>
                                            <Input 
                                                placeholder="e.g. https://discord.gg/yourserver"
                                                value={paymentSettings.discordInviteUrl || ""}
                                                onChange={(e) => setPaymentSettings({ ...paymentSettings, discordInviteUrl: e.target.value })}
                                                className="bg-background/60 text-xs"
                                            />
                                            <p className="text-[11px] text-muted-foreground">Presented to users during onboarding / join wizard.</p>
                                        </div>

                                        <div className="space-y-1.5">
                                            <Label className="text-xs font-semibold">Subscription Grace Period (Days)</Label>
                                            <Input 
                                                type="number"
                                                min="0"
                                                max="30"
                                                value={paymentSettings.subscriptionGracePeriodDays ?? 3}
                                                onChange={(e) => setPaymentSettings({ ...paymentSettings, subscriptionGracePeriodDays: parseInt(e.target.value, 10) || 0 })}
                                                className="bg-background/60 text-xs font-mono"
                                            />
                                            <p className="text-[11px] text-muted-foreground">Days allowed past expiration before auto-suspending account.</p>
                                        </div>
                                    </div>

                                    {/* AUTO-SUSPEND EXPIRED ACCOUNTS TOGGLE */}
                                    <div className="p-3.5 rounded-xl border border-border/50 bg-background/40 flex items-center justify-between gap-4">
                                        <div className="space-y-0.5">
                                            <div className="flex items-center gap-2">
                                                <Label htmlFor="auto-suspend-toggle" className="text-xs font-bold text-foreground cursor-pointer">
                                                    Automatic Access Suspension on Expiration
                                                </Label>
                                                <Badge variant="outline" className={`text-[10px] px-1.5 py-0 ${paymentSettings.autoSuspendExpiredAccounts ? "bg-amber-500/10 dark:bg-amber-950/40 text-amber-800 dark:text-amber-300 border-amber-500/40" : "bg-muted/40 text-muted-foreground border-border/40"}`}>
                                                    {paymentSettings.autoSuspendExpiredAccounts ? "Active" : "Disabled (Safe Default)"}
                                                </Badge>
                                            </div>
                                            <p className="text-[11px] text-muted-foreground leading-tight">
                                                When enabled, accounts past their trial or membership date + grace period are automatically suspended and their Plex server shares revoked by the background scheduler. Disabled by default for full manual oversight.
                                            </p>
                                        </div>
                                        <Switch 
                                            id="auto-suspend-toggle"
                                            checked={paymentSettings.autoSuspendExpiredAccounts ?? false}
                                            onCheckedChange={(val) => setPaymentSettings({ ...paymentSettings, autoSuspendExpiredAccounts: val })}
                                        />
                                    </div>

                                    <div className="space-y-1.5 pt-2 border-t border-border/30">
                                        <Label className="text-xs font-semibold">Custom Payment & Subscription Instructions</Label>
                                        <Textarea 
                                            rows={3}
                                            placeholder="e.g. Send payment via Friends & Family. Please include your username in the transaction note so your subscription can be activated immediately!"
                                            value={paymentSettings.paymentInstructions}
                                            onChange={(e) => setPaymentSettings({ ...paymentSettings, paymentInstructions: e.target.value })}
                                            className="bg-background/60 text-xs"
                                        />
                                    </div>
                                </div>

                                {/* DEFAULT PLEX LIBRARIES SELECTION (REGULAR / FULL MEMBERS) */}
                                <div className="space-y-3 pt-2 border-t border-border/40">
                                    <div className="flex items-center justify-between">
                                        <div>
                                            <div className="flex items-center gap-2">
                                                <Label className="text-xs font-bold text-foreground">Default Shared Plex Libraries for Regular Members & Signups</Label>
                                                <Badge variant="outline" className="text-[10px] px-1.5 py-0 bg-emerald-500/10 text-emerald-800 dark:text-emerald-300 border-emerald-500/30">Full Member Shelf</Badge>
                                            </div>
                                            <p className="text-[11px] text-muted-foreground">
                                                Select which default Plex libraries are shared automatically with regular full members upon signup or approval. To configure Jellyfin, Emby, and overall server library whitelists, visit <Link href="/settings?tab=servers" className="text-amber-700 dark:text-amber-400 hover:text-amber-800 dark:hover:text-amber-300 underline font-medium">System Settings ➔ Media Servers</Link>.
                                            </p>
                                        </div>
                                        <Button 
                                            type="button" 
                                            variant="ghost" 
                                            size="sm" 
                                            className="h-7 text-xs text-primary"
                                            onClick={loadLibraries}
                                            disabled={loadingLibraries}
                                        >
                                            {loadingLibraries ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5 mr-1" />}
                                            Refresh Libraries
                                        </Button>
                                    </div>

                                    {serverLibraries.length === 0 ? (
                                        <div className="text-xs text-muted-foreground p-4 bg-muted/20 rounded-xl border border-border/40">
                                            No Plex libraries detected. Verify your Admin Plex token is configured in Settings.
                                        </div>
                                    ) : (
                                        <div className="space-y-3">
                                            {serverLibraries.map((srv) => {
                                                const srvSections = srv.sections || [];
                                                const srvSelectedCount = srvSections.filter((sec: any) => 
                                                    isDefaultSelected(srv.serverId, sec.id, sec.key)
                                                ).length;
                                                const allSrvSelected = srvSections.length > 0 && srvSelectedCount === srvSections.length;

                                                return (
                                                    <div key={srv.serverId} className="p-3 bg-muted/10 rounded-xl border border-border/40 space-y-2">
                                                        <div className="flex items-center justify-between pb-1.5 border-b border-border/30">
                                                            <div className="flex items-center gap-2">
                                                                <Server className="h-3.5 w-3.5 text-primary" />
                                                                <span className="font-bold text-xs text-foreground">{srv.serverName || "Plex Server"}</span>
                                                                <Badge variant="outline" className="text-[10px] px-1.5 py-0 bg-background/50">
                                                                    {srvSelectedCount}/{srvSections.length} Default
                                                                </Badge>
                                                            </div>
                                                            <Button
                                                                type="button"
                                                                variant="ghost"
                                                                size="sm"
                                                                className="h-6 px-2 text-[11px] text-muted-foreground hover:text-foreground"
                                                                onClick={() => {
                                                                    const srvKeys = srvSections
                                                                        .filter((sec: any) => {
                                                                            const tLower = (sec.title || "").toLowerCase();
                                                                            return !tLower.includes("audiobook") && !tLower.includes("audio book");
                                                                        })
                                                                        .map((sec: any) => `${srv.serverId}:${sec.id}`);
                                                                    const srvRawIds = srvSections.map((sec: any) => String(sec.id));
                                                                    setDefaultSelectedKeys(prev => {
                                                                        const otherKeys = prev.filter(k => !k.startsWith(`${srv.serverId}:`) && !srvRawIds.includes(k));
                                                                        return allSrvSelected ? otherKeys : [...otherKeys, ...srvKeys];
                                                                    });
                                                                }}
                                                            >
                                                                {allSrvSelected ? "Deselect All" : "Select All"}
                                                            </Button>
                                                        </div>

                                                        <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                                                            {srvSections.map((sec: any) => {
                                                                const uniqueKey = `${srv.serverId}:${sec.id}`;
                                                                const isChecked = isDefaultSelected(srv.serverId, sec.id, sec.key);
                                                                const isAudiobookSec = (sec.title || "").toLowerCase().includes("audiobook") || (sec.title || "").toLowerCase().includes("audio book");
                                                                return (
                                                                    <label 
                                                                        key={uniqueKey} 
                                                                        onClick={(e) => {
                                                                            e.preventDefault();
                                                                            handleToggleDefaultSection(srv.serverId, sec.id, sec.key);
                                                                        }}
                                                                        className={`flex items-center gap-2 p-2 rounded-lg border text-xs font-medium cursor-pointer transition-colors ${
                                                                            isChecked ? "bg-primary/15 border-primary/40 text-foreground font-semibold" : "bg-background/40 border-border/30 text-muted-foreground hover:text-foreground"
                                                                        }`}
                                                                    >
                                                                        <input 
                                                                            type="checkbox"
                                                                            checked={isChecked}
                                                                            onChange={() => {}}
                                                                            className="rounded border-border text-primary focus:ring-primary h-3.5 w-3.5 shrink-0 pointer-events-none"
                                                                        />
                                                                        <span className="truncate">{sec.title}</span>
                                                                        {isAudiobookSec ? (
                                                                            <Badge variant="outline" className="text-[9px] px-1 py-0 h-3.5 border-teal-500/30 text-teal-700 dark:text-teal-400 bg-teal-500/10 dark:bg-teal-950/20 shrink-0">
                                                                                Opt-in Add-on
                                                                            </Badge>
                                                                        ) : (
                                                                            <span className="text-[9px] text-muted-foreground uppercase shrink-0">({sec.type})</span>
                                                                        )}
                                                                    </label>
                                                                );
                                                            })}
                                                        </div>
                                                    </div>
                                                );
                                            })}
                                        </div>
                                    )}
                                </div>

                                {/* DEFAULT PLEX LIBRARIES SELECTION FOR TRIAL ACCOUNTS (Trial Safe Pool) */}
                                <div id="trial-safe-pool" className="space-y-3 pt-2 border-t border-border/40 scroll-mt-24">
                                    <div className="flex items-center justify-between">
                                        <div>
                                            <div className="flex items-center gap-2">
                                                <Label className="text-xs font-bold text-foreground">Default Shared Plex Libraries for Trial Accounts</Label>
                                                <Badge variant="outline" className="text-[10px] px-1.5 py-0 bg-amber-500/10 text-amber-800 dark:text-amber-300 border-amber-500/30">Trial Safe Pool / Restricted Shelf</Badge>
                                            </div>
                                            <p className="text-[11px] text-muted-foreground">Select which server library sections are shared with prospective trial users. Trial users are restricted strictly to this pool and cannot access full member libraries.</p>
                                        </div>
                                        <Button 
                                            type="button" 
                                            variant="ghost" 
                                            size="sm" 
                                            className="h-7 text-xs text-primary"
                                            onClick={loadLibraries}
                                            disabled={loadingLibraries}
                                        >
                                            {loadingLibraries ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5 mr-1" />}
                                            Refresh Libraries
                                        </Button>
                                    </div>

                                    {serverLibraries.length === 0 ? (
                                        <div className="text-xs text-muted-foreground p-4 bg-muted/20 rounded-xl border border-border/40">
                                            No Plex libraries detected. Verify your Admin Plex token is configured in Settings.
                                        </div>
                                    ) : (
                                        <div className="space-y-3">
                                            {serverLibraries.map((srv) => {
                                                const srvSections = srv.sections || [];
                                                const srvSelectedCount = srvSections.filter((sec: any) => 
                                                    isTrialDefaultSelected(srv.serverId, sec.id, sec.key)
                                                ).length;
                                                const allSrvSelected = srvSections.length > 0 && srvSelectedCount === srvSections.length;

                                                return (
                                                    <div key={srv.serverId} className="p-3 bg-muted/10 rounded-xl border border-border/40 space-y-2">
                                                        <div className="flex items-center justify-between pb-1.5 border-b border-border/30">
                                                            <div className="flex items-center gap-2">
                                                                <Server className="h-3.5 w-3.5 text-amber-700 dark:text-amber-400" />
                                                                <span className="font-bold text-xs text-foreground">{srv.serverName || "Plex Server"}</span>
                                                                <Badge variant="outline" className="text-[10px] px-1.5 py-0 bg-background/50 text-amber-800 dark:text-amber-300">
                                                                    {srvSelectedCount}/{srvSections.length} Trial Default
                                                                </Badge>
                                                            </div>
                                                            <Button
                                                                type="button"
                                                                variant="ghost"
                                                                size="sm"
                                                                className="h-6 px-2 text-[11px] text-muted-foreground hover:text-foreground"
                                                                onClick={() => {
                                                                    const srvKeys = srvSections
                                                                        .filter((sec: any) => {
                                                                            const tLower = (sec.title || "").toLowerCase();
                                                                            return !tLower.includes("audiobook") && !tLower.includes("audio book");
                                                                        })
                                                                        .map((sec: any) => `${srv.serverId}:${sec.id}`);
                                                                    const srvRawIds = srvSections.map((sec: any) => String(sec.id));
                                                                    setDefaultTrialSelectedKeys(prev => {
                                                                        const otherKeys = prev.filter(k => !k.startsWith(`${srv.serverId}:`) && !srvRawIds.includes(k));
                                                                        return allSrvSelected ? otherKeys : [...otherKeys, ...srvKeys];
                                                                    });
                                                                }}
                                                            >
                                                                {allSrvSelected ? "Deselect All" : "Select All"}
                                                            </Button>
                                                        </div>

                                                        <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                                                            {srvSections.map((sec: any) => {
                                                                const uniqueKey = `${srv.serverId}:${sec.id}`;
                                                                const isChecked = isTrialDefaultSelected(srv.serverId, sec.id, sec.key);
                                                                const isAudiobookSec = (sec.title || "").toLowerCase().includes("audiobook") || (sec.title || "").toLowerCase().includes("audio book");
                                                                return (
                                                                    <label 
                                                                        key={uniqueKey} 
                                                                        onClick={(e) => {
                                                                            e.preventDefault();
                                                                            handleToggleTrialDefaultSection(srv.serverId, sec.id, sec.key);
                                                                        }}
                                                                        className={`flex items-center gap-2 p-2 rounded-lg border text-xs font-medium cursor-pointer transition-colors ${
                                                                            isChecked ? "bg-amber-500/15 border-amber-500/40 text-foreground font-semibold" : "bg-background/40 border-border/30 text-muted-foreground hover:text-foreground"
                                                                        }`}
                                                                    >
                                                                        <input 
                                                                            type="checkbox"
                                                                            checked={isChecked}
                                                                            onChange={() => {}}
                                                                            className="rounded border-border text-amber-500 focus:ring-amber-500 h-3.5 w-3.5 shrink-0 pointer-events-none"
                                                                        />
                                                                        <span className="truncate">{sec.title}</span>
                                                                        {isAudiobookSec ? (
                                                                            <Badge variant="outline" className="text-[9px] px-1 py-0 h-3.5 border-teal-500/30 text-teal-700 dark:text-teal-400 bg-teal-500/10 dark:bg-teal-950/20 shrink-0">
                                                                                Opt-in Add-on
                                                                            </Badge>
                                                                        ) : (
                                                                            <span className="text-[9px] text-muted-foreground uppercase shrink-0">({sec.type})</span>
                                                                        )}
                                                                    </label>
                                                                );
                                                            })}
                                                        </div>
                                                    </div>
                                                );
                                            })}
                                        </div>
                                    )}
                                </div>

                                {/* DEFAULT PLEX LIBRARIES SELECTION FOR KIDS ACCOUNTS */}
                                <div className="space-y-3 pt-2 border-t border-border/40">
                                    <div className="flex items-center justify-between">
                                        <div>
                                            <div className="flex items-center gap-2">
                                                <Label className="text-xs font-bold text-foreground">Default Shared Plex Libraries for Kids Accounts</Label>
                                                <Badge variant="outline" className="text-[10px] px-1.5 py-0 bg-blue-500/10 text-blue-800 dark:text-blue-300 border-blue-500/30">Kids Server / Safe Shelf</Badge>
                                            </div>
                                            <p className="text-[11px] text-muted-foreground">Select which server library sections are shared by default when members create a Kids sub-account. Kids accounts inherit this library pool and automatic PG rating restrictions.</p>
                                        </div>
                                        <Button 
                                            type="button" 
                                            variant="ghost" 
                                            size="sm" 
                                            className="h-7 text-xs text-primary"
                                            onClick={loadLibraries}
                                            disabled={loadingLibraries}
                                        >
                                            {loadingLibraries ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5 mr-1" />}
                                            Refresh Libraries
                                        </Button>
                                    </div>

                                    {serverLibraries.length === 0 ? (
                                        <div className="text-xs text-muted-foreground p-4 bg-muted/20 rounded-xl border border-border/40">
                                            No Plex libraries detected. Verify your Admin Plex token is configured in Settings.
                                        </div>
                                    ) : (
                                        <div className="space-y-3">
                                            {serverLibraries.map((srv) => {
                                                const srvSections = srv.sections || [];
                                                const srvSelectedCount = srvSections.filter((sec: any) => 
                                                    isKidsDefaultSelected(srv.serverId, sec.id, sec.key)
                                                ).length;
                                                const allSrvSelected = srvSections.length > 0 && srvSelectedCount === srvSections.length;

                                                return (
                                                    <div key={srv.serverId} className="p-3 bg-muted/10 rounded-xl border border-border/40 space-y-2">
                                                        <div className="flex items-center justify-between pb-1.5 border-b border-border/30">
                                                            <div className="flex items-center gap-2">
                                                                <Server className="h-3.5 w-3.5 text-blue-700 dark:text-blue-400" />
                                                                <span className="font-bold text-xs text-foreground">{srv.serverName || "Plex Server"}</span>
                                                                <Badge variant="outline" className="text-[10px] px-1.5 py-0 bg-background/50 text-blue-800 dark:text-blue-300">
                                                                    {srvSelectedCount}/{srvSections.length} Kids Default
                                                                </Badge>
                                                            </div>
                                                            <Button
                                                                type="button"
                                                                variant="ghost"
                                                                size="sm"
                                                                className="h-6 px-2 text-[11px] text-muted-foreground hover:text-foreground"
                                                                onClick={() => {
                                                                    const srvKeys = srvSections.map((sec: any) => `${srv.serverId}:${sec.id}`);
                                                                    const srvRawIds = srvSections.map((sec: any) => String(sec.id));
                                                                    setDefaultKidsSelectedKeys(prev => {
                                                                        const otherKeys = prev.filter(k => !k.startsWith(`${srv.serverId}:`) && !srvRawIds.includes(k));
                                                                        return allSrvSelected ? otherKeys : [...otherKeys, ...srvKeys];
                                                                    });
                                                                }}
                                                            >
                                                                {allSrvSelected ? "Deselect All" : "Select All"}
                                                            </Button>
                                                        </div>

                                                        <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                                                            {srvSections.map((sec: any) => {
                                                                const uniqueKey = `${srv.serverId}:${sec.id}`;
                                                                const isChecked = isKidsDefaultSelected(srv.serverId, sec.id, sec.key);
                                                                return (
                                                                    <label 
                                                                        key={uniqueKey} 
                                                                        onClick={(e) => {
                                                                            e.preventDefault();
                                                                            handleToggleKidsDefaultSection(srv.serverId, sec.id, sec.key);
                                                                        }}
                                                                        className={`flex items-center gap-2 p-2 rounded-lg border text-xs font-medium cursor-pointer transition-colors ${
                                                                            isChecked ? "bg-blue-500/15 border-blue-500/40 text-foreground font-semibold" : "bg-background/40 border-border/30 text-muted-foreground hover:text-foreground"
                                                                        }`}
                                                                    >
                                                                        <input 
                                                                            type="checkbox"
                                                                            checked={isChecked}
                                                                            onChange={() => {}}
                                                                            className="rounded border-border text-blue-500 focus:ring-blue-500 h-3.5 w-3.5 shrink-0 pointer-events-none"
                                                                        />
                                                                        <span className="truncate">{sec.title}</span>
                                                                        <span className="text-[9px] text-muted-foreground uppercase shrink-0">({sec.type})</span>
                                                                    </label>
                                                                );
                                                            })}
                                                        </div>
                                                    </div>
                                                );
                                            })}
                                        </div>
                                    )}
                                </div>

                                {/* ADD-ONS CATALOG & AVAILABILITY MANAGER */}
                                <div className="p-4 rounded-2xl bg-muted/50 dark:bg-white/[0.02] border border-border/70 dark:border-white/[0.06] space-y-4">
                                    <div className="flex items-center justify-between">
                                        <div className="flex items-center gap-2 text-xs font-bold uppercase tracking-wider text-amber-700 dark:text-amber-400">
                                            <Sparkles className="h-4 w-4" />
                                            <span>Add-ons &amp; Household Features (Modular Availability Controls)</span>
                                        </div>
                                        <Badge variant="outline" className="text-[10px] px-2 py-0.5 bg-amber-500/10 text-amber-800 dark:text-amber-300 border-amber-500/30">
                                            Live Feature Flags
                                        </Badge>
                                    </div>
                                    <p className="text-xs text-muted-foreground leading-relaxed">
                                        Toggle availability for each add-on feature. Add-ons marked as <strong>Available</strong> can be enabled by users on their settings page. Disabled add-ons are locked as "Coming Soon" or hidden from user activation until ready.
                                    </p>
                                    <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3 pt-1">
                                        {adminAddonsCatalog.map((addon) => {
                                            const isLocked = ["extra_kid_profile", "extra_living_room", "iptv_livetv", "emby_access", "music_streaming", "priority_requests"].includes(addon.id);
                                            const isAvail = !isLocked && addon.isAvailable !== false;
                                            const isToggling = togglingAdminAddonId === addon.id;
                                            return (
                                                <div 
                                                    key={addon.id} 
                                                    className={`p-3.5 rounded-xl border flex flex-col justify-between gap-3 transition-all ${
                                                        isAvail 
                                                            ? "bg-background/60 border-border/60" 
                                                            : "bg-muted/10 border-border/30 opacity-70"
                                                    }`}
                                                >
                                                    <div className="space-y-1.5">
                                                        <div className="flex items-center justify-between gap-2">
                                                            <div className="flex items-center gap-2">
                                                                {addon.icon === "tv" ? (
                                                                    <Tv className="h-4 w-4 text-cyan-700 dark:text-cyan-400 shrink-0" />
                                                                ) : addon.icon === "music" ? (
                                                                    <Music className="h-4 w-4 text-emerald-700 dark:text-emerald-400 shrink-0" />
                                                                ) : addon.icon === "book" ? (
                                                                    <BookOpen className="h-4 w-4 text-amber-700 dark:text-amber-400 shrink-0" />
                                                                ) : addon.icon === "headphones" ? (
                                                                    <Headphones className="h-4 w-4 text-teal-700 dark:text-teal-400 shrink-0" />
                                                                ) : addon.icon === "server" ? (
                                                                    <Server className="h-4 w-4 text-sky-700 dark:text-sky-400 shrink-0" />
                                                                ) : addon.icon === "baby" ? (
                                                                    <Baby className="h-4 w-4 text-sky-700 dark:text-sky-400 shrink-0" />
                                                                ) : addon.icon === "monitor" ? (
                                                                    <Monitor className="h-4 w-4 text-amber-700 dark:text-amber-400 shrink-0" />
                                                                ) : (
                                                                    <Sparkles className="h-4 w-4 text-amber-700 dark:text-amber-400 shrink-0" />
                                                                )}
                                                                <span className="font-bold text-xs text-foreground truncate">{addon.name}</span>
                                                            </div>
                                                            <Badge variant="outline" className={`text-[9px] px-1.5 py-0 shrink-0 ${addon.isFree ? "bg-emerald-500/10 text-emerald-700 dark:text-emerald-400 border-emerald-500/30" : "bg-amber-500/10 text-amber-700 dark:text-amber-400 border-amber-500/30"}`}>
                                                                {addon.isFree ? "Free" : `$${addon.price}/mo`}
                                                            </Badge>
                                                        </div>
                                                        <p className="text-[11px] text-muted-foreground line-clamp-2">
                                                            {addon.description}
                                                        </p>
                                                    </div>

                                                    <div className="pt-2 flex items-center justify-between border-t border-border/30 text-xs">
                                                        <span className={`text-[10px] font-semibold ${isAvail ? "text-emerald-700 dark:text-emerald-400" : "text-muted-foreground"}`}>
                                                            {isAvail ? "✅ Available to Users" : isLocked ? "🔒 In Development" : "🔒 Disabled / Coming Soon"}
                                                        </span>
                                                        <div className="flex items-center gap-2">
                                                            {isToggling && <Loader2 className="h-3 w-3 animate-spin text-primary" />}
                                                            <Switch 
                                                                checked={isAvail}
                                                                disabled={isToggling || isLocked}
                                                                onCheckedChange={(checked) => handleToggleAdminAddonAvailability(addon.id, checked)}
                                                            />
                                                        </div>
                                                    </div>
                                                </div>
                                            );
                                        })}
                                    </div>
                                </div>

                                {/* REQUIRE REFERRAL SWITCH */}
                                <div className="pt-2 border-t border-border/40 flex items-center justify-between">
                                    <div className="space-y-0.5">
                                        <Label className="text-xs font-bold text-foreground">Require Invite Link to Join</Label>
                                        <p className="text-[11px] text-muted-foreground">When enabled, visitors to <code className="bg-muted px-1 py-0.5 rounded">/join</code> must have a valid referral code to sign up.</p>
                                    </div>
                                    <Switch 
                                        checked={paymentSettings.requireReferralForSignup}
                                        onCheckedChange={(checked) => setPaymentSettings({ ...paymentSettings, requireReferralForSignup: checked })}
                                    />
                                </div>

                                {/* MEMBERSHIP TIERS SWITCH (CLEANED UP DUMMY CONTROL) */}

                                <Button 
                                    type="submit" 
                                    disabled={savingSettings}
                                    className="w-full font-bold bg-emerald-600 hover:bg-emerald-500 text-white transition-all hover:ring-2 hover:ring-emerald-400/40 active:scale-98"
                                >
                                    {savingSettings ? <Loader2 className="h-4 w-4 animate-spin mr-2" /> : <Sparkles className="h-4 w-4 mr-2" />}
                                    Save Onboarding & Payment Settings
                                </Button>
                            </form>
                        </CardContent>
                    </Card>
                </TabsContent>

                {/* ========================================================================= */}
                {/* TAB 4: EMAIL PAYMENT SCRAPER & AUTOMATED SUBSCRIPTION FULFILLMENT */}
                {/* ========================================================================= */}
                <TabsContent value="scraper" className="space-y-6 animate-in fade-in-50 duration-200">
                    <PaymentEmailManager />
                </TabsContent>

                {/* ========================================================================= */}
                {/* TAB 5: ADMIN APPROVAL QUEUE & ACTION STAGING GATE */}
                {/* ========================================================================= */}
                <TabsContent value="approvals" className="space-y-6 animate-in fade-in-50 duration-200">
                    {/* Header info */}
                    <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4">
                        <div>
                            <h4 className="text-lg font-bold text-foreground flex items-center gap-2">
                                <ShieldAlert className="h-5 w-5 text-amber-700 dark:text-amber-400" />
                                Admin Approval Center & Action Staging Gate
                            </h4>
                            <p className="text-xs text-muted-foreground">
                                Review, approve, or reject pending system actions before they execute on live Plex servers or send emails to users.
                            </p>
                        </div>
                        <div className="flex items-center gap-2">
                            <Button
                                type="button"
                                variant="outline"
                                size="sm"
                                onClick={() => loadApprovals(true)}
                                disabled={loadingApprovals}
                                className="h-9 gap-1.5 text-xs font-semibold"
                            >
                                <RefreshCw className={`h-3.5 w-3.5 ${loadingApprovals ? "animate-spin" : ""}`} />
                                Refresh
                            </Button>
                        </div>
                    </div>

                    {/* Notification Messages */}
                    {approvalSuccessMsg && (
                        <div className="p-3 bg-emerald-500/10 border border-emerald-500/30 rounded-xl text-emerald-700 dark:text-emerald-400 text-xs font-medium flex items-center justify-between">
                            <span>{approvalSuccessMsg}</span>
                            <Button variant="ghost" size="sm" className="h-6 w-6 p-0 text-emerald-700 dark:text-emerald-400" onClick={() => setApprovalSuccessMsg("")}>✕</Button>
                        </div>
                    )}
                    {approvalErrMsg && (
                        <div className="p-3 bg-rose-500/10 border border-rose-500/30 rounded-xl text-rose-700 dark:text-rose-400 text-xs font-medium flex items-center justify-between">
                            <span>{approvalErrMsg}</span>
                            <Button variant="ghost" size="sm" className="h-6 w-6 p-0 text-rose-700 dark:text-rose-400" onClick={() => setApprovalErrMsg("")}>✕</Button>
                        </div>
                    )}

                    {/* KPI STATS CARDS */}
                    <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                        <Card className="bg-card dark:bg-[#121218] border-border/50 p-4">
                            <div className="flex items-center justify-between">
                                <span className="text-xs text-muted-foreground font-medium">Pending Review</span>
                                <Clock className="h-4 w-4 text-amber-700 dark:text-amber-400" />
                            </div>
                            <div className="mt-2 text-2xl font-black text-amber-700 dark:text-amber-400">{approvalCounts.pendingCount}</div>
                            <span className="text-[10px] text-muted-foreground">Actions awaiting review</span>
                        </Card>
                        <Card className="bg-card dark:bg-[#121218] border-border/50 p-4">
                            <div className="flex items-center justify-between">
                                <span className="text-xs text-muted-foreground font-medium">Approved & Applied</span>
                                <CheckCircle2 className="h-4 w-4 text-emerald-700 dark:text-emerald-400" />
                            </div>
                            <div className="mt-2 text-2xl font-black text-emerald-700 dark:text-emerald-400">{approvalCounts.approvedCount}</div>
                            <span className="text-[10px] text-muted-foreground">Authorized by admins</span>
                        </Card>
                        <Card className="bg-card dark:bg-[#121218] border-border/50 p-4">
                            <div className="flex items-center justify-between">
                                <span className="text-xs text-muted-foreground font-medium">Rejected</span>
                                <XCircle className="h-4 w-4 text-rose-700 dark:text-rose-400" />
                            </div>
                            <div className="mt-2 text-2xl font-black text-rose-700 dark:text-rose-400">{approvalCounts.rejectedCount}</div>
                            <span className="text-[10px] text-muted-foreground">Dismissed or blocked</span>
                        </Card>
                        <Card className="bg-card dark:bg-[#121218] border-border/50 p-4">
                            <div className="flex items-center justify-between">
                                <span className="text-xs text-muted-foreground font-medium">Total Staged</span>
                                <Shield className="h-4 w-4 text-blue-700 dark:text-blue-400" />
                            </div>
                            <div className="mt-2 text-2xl font-black text-blue-700 dark:text-blue-400">{approvalCounts.totalCount}</div>
                            <span className="text-[10px] text-muted-foreground">Lifetime audit history</span>
                        </Card>
                    </div>

                    {/* APPROVAL WORKFLOW GOVERNANCE TOGGLES */}
                    <Card className="border-border/60 bg-card dark:bg-[#121218] shadow-md">
                        <CardHeader className="pb-3 border-b border-border/40">
                            <CardTitle className="text-sm font-bold flex items-center gap-2 text-foreground">
                                <SlidersHorizontal className="h-4 w-4 text-primary" />
                                Action Approval Gates & Governance
                            </CardTitle>
                            <CardDescription className="text-xs">
                                Configure which actions require explicit admin review before affecting real servers or users.
                            </CardDescription>
                        </CardHeader>
                        <CardContent className="pt-4 space-y-4">
                            <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3 p-3 bg-muted/20 rounded-xl border border-border/40">
                                <div className="space-y-0.5">
                                    <Label className="text-xs font-semibold text-foreground flex items-center gap-2">
                                        <FolderCheck className="h-3.5 w-3.5 text-blue-700 dark:text-blue-400" />
                                        Require Admin Approval for Plex Access Changes
                                    </Label>
                                    <p className="text-[11px] text-muted-foreground">
                                        When enabled, all modifications to user Plex library shares (granting new access, removing libraries, or expired account revocations) are staged in this queue instead of pushing immediately to live Plex servers.
                                    </p>
                                </div>
                                <Switch
                                    checked={approvalSettings.requireApprovalForPlexChanges}
                                    onCheckedChange={(checked) => handleToggleApprovalSetting("requireApprovalForPlexChanges", checked)}
                                    disabled={savingApprovalSettings}
                                />
                            </div>

                            <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3 p-3 bg-muted/20 rounded-xl border border-border/40">
                                <div className="space-y-0.5">
                                    <Label className="text-xs font-semibold text-foreground flex items-center gap-2">
                                        <Mail className="h-3.5 w-3.5 text-emerald-700 dark:text-emerald-400" />
                                        Require Admin Approval for Outgoing Emails
                                    </Label>
                                    <p className="text-[11px] text-muted-foreground">
                                        When enabled, all automated notifications (welcome emails, account approvals, media request alerts, ticket updates, broadcasts) are held in this queue until approved before dispatching via SMTP.
                                    </p>
                                </div>
                                <Switch
                                    checked={approvalSettings.requireApprovalForEmails}
                                    onCheckedChange={(checked) => handleToggleApprovalSetting("requireApprovalForEmails", checked)}
                                    disabled={savingApprovalSettings}
                                />
                            </div>

                            {/* GRANULAR EMAIL APPROVAL POLICIES */}
                            <div className="p-4 rounded-xl border border-emerald-500/30 bg-emerald-500/10 dark:bg-emerald-950/10 space-y-4">
                                {!approvalSettings.requireApprovalForEmails && (
                                    <div className="bg-amber-500/10 dark:bg-amber-950/30 border border-amber-500/40 rounded-lg p-3 text-xs text-amber-800 dark:text-amber-300 flex items-center gap-2">
                                        <AlertTriangle className="h-4 w-4 shrink-0 text-amber-700 dark:text-amber-400" />
                                        <span>
                                            <strong>Master Outgoing Gate Disabled:</strong> The master toggle above is currently OFF. All emails will auto-send via SMTP until the master toggle is enabled. You can configure individual policies below in advance.
                                        </span>
                                    </div>
                                )}
                                <div className="flex flex-col md:flex-row md:items-center justify-between gap-3 pb-3 border-b border-emerald-500/20">
                                    <div>
                                        <div className="flex items-center gap-2">
                                            <span className="text-xs font-bold text-foreground">Granular Outgoing Email Approval Policy</span>
                                            <Badge variant="outline" className="text-[10px] bg-emerald-500/10 text-emerald-700 dark:text-emerald-400 border-emerald-500/30 font-medium">
                                                Individual Controls
                                            </Badge>
                                        </div>
                                            <p className="text-[11px] text-muted-foreground mt-0.5">
                                                Control every type of email automatically going out via SMTP vs. requiring approval. Uncheck any template (such as Send to Kindle) to let it send immediately without admin approval.
                                            </p>
                                        </div>
                                        <div className="flex items-center gap-1.5 shrink-0 flex-wrap">
                                            <Button
                                                type="button"
                                                size="sm"
                                                variant="outline"
                                                onClick={handleApplyKindleAutoSendPreset}
                                                disabled={savingApprovalSettings}
                                                className="h-7 text-[11px] font-semibold border-amber-500/40 text-amber-800 dark:text-amber-300 hover:bg-amber-500/10 gap-1.5"
                                            >
                                                <Zap className="h-3 w-3 text-amber-700 dark:text-amber-400" />
                                                ⚡ Auto-Send Kindle Only
                                            </Button>
                                            <Button
                                                type="button"
                                                size="sm"
                                                variant="outline"
                                                onClick={() => handleSetAllEmailApprovals(true)}
                                                disabled={savingApprovalSettings}
                                                className="h-7 text-[11px] font-semibold border-border/50 text-muted-foreground hover:text-foreground"
                                            >
                                                Require All
                                            </Button>
                                            <Button
                                                type="button"
                                                size="sm"
                                                variant="outline"
                                                onClick={() => handleSetAllEmailApprovals(false)}
                                                disabled={savingApprovalSettings}
                                                className="h-7 text-[11px] font-semibold border-border/50 text-muted-foreground hover:text-foreground"
                                            >
                                                Auto-Send All
                                            </Button>
                                        </div>
                                    </div>

                                    {/* SEARCH & CATEGORY FILTER */}
                                    <div className="flex flex-col sm:flex-row items-center gap-2">
                                        <div className="relative w-full sm:w-64">
                                            <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-muted-foreground" />
                                            <Input
                                                type="text"
                                                placeholder="Search email templates..."
                                                value={emailTemplateSearch}
                                                onChange={(e) => setEmailTemplateSearch(e.target.value)}
                                                className="h-8 pl-8 text-xs bg-background/60"
                                            />
                                        </div>
                                        <div className="flex items-center gap-1 overflow-x-auto w-full sm:w-auto pb-1 sm:pb-0">
                                            {["ALL", "KINDLE", "REQUESTS", "AUTH", "TRIALS", "PAYMENTS", "SUPPORT", "BROADCAST"].map((cat) => (
                                                <Button
                                                    key={cat}
                                                    type="button"
                                                    size="sm"
                                                    variant={emailTemplateCategory === cat ? "default" : "ghost"}
                                                    onClick={() => setEmailTemplateCategory(cat)}
                                                    className="h-7 px-2 text-[10px] font-semibold shrink-0"
                                                >
                                                    {cat === "ALL" ? "All" : cat.charAt(0) + cat.slice(1).toLowerCase()}
                                                </Button>
                                            ))}
                                        </div>
                                    </div>

                                    {/* TEMPLATES GRID */}
                                    {loadingEmailTemplates ? (
                                        <div className="flex items-center justify-center p-6 text-xs text-muted-foreground gap-2">
                                            <Loader2 className="h-4 w-4 animate-spin text-primary" />
                                            Loading email templates...
                                        </div>
                                    ) : (
                                        <div className="grid grid-cols-1 md:grid-cols-2 gap-2 max-h-[380px] overflow-y-auto pr-1">
                                            {emailTemplatesList
                                                .filter(t => {
                                                    if (emailTemplateCategory !== "ALL" && t.category !== emailTemplateCategory) {
                                                        return false;
                                                    }
                                                    if (emailTemplateSearch.trim()) {
                                                        const q = emailTemplateSearch.toLowerCase();
                                                        return (
                                                            t.name?.toLowerCase().includes(q) ||
                                                            t.description?.toLowerCase().includes(q) ||
                                                            t.subject?.toLowerCase().includes(q) ||
                                                            t.id?.toLowerCase().includes(q)
                                                        );
                                                    }
                                                    return true;
                                                })
                                                .map((template) => {
                                                    const isRequired = approvalSettings.emailApprovalPolicy?.[template.id] !== false;
                                                    return (
                                                        <div
                                                            key={template.id}
                                                            className={`p-3 rounded-lg border transition-all flex items-start justify-between gap-3 ${
                                                                isRequired
                                                                    ? "bg-card/95 dark:bg-[#181822]/90 border-amber-500/30 hover:border-amber-500/50"
                                                                    : "bg-card/95 dark:bg-[#142018]/90 border-emerald-500/30 hover:border-emerald-500/50"
                                                            }`}
                                                        >
                                                            <div className="space-y-1 min-w-0 flex-1">
                                                                <div className="flex items-center gap-1.5 flex-wrap">
                                                                    <span className="text-xs font-semibold text-foreground truncate">
                                                                        {template.name}
                                                                    </span>
                                                                    <Badge
                                                                        variant="outline"
                                                                        className={`text-[9px] px-1.5 py-0 font-medium ${
                                                                            template.category === "KINDLE"
                                                                                ? "bg-amber-500/10 text-amber-700 dark:text-amber-400 border-amber-500/30"
                                                                                : template.category === "REQUESTS"
                                                                                ? "bg-sky-500/10 text-sky-700 dark:text-sky-400 border-sky-500/30"
                                                                                : "bg-muted/50 text-muted-foreground border-border/40"
                                                                        }`}
                                                                    >
                                                                        {template.category}
                                                                    </Badge>
                                                                    {isRequired ? (
                                                                        <Badge variant="outline" className="text-[9px] px-1.5 py-0 bg-amber-500/10 text-amber-700 dark:text-amber-400 border-amber-500/30 font-medium">
                                                                            Requires Approval
                                                                        </Badge>
                                                                    ) : (
                                                                        <Badge variant="outline" className="text-[9px] px-1.5 py-0 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400 border-emerald-500/30 font-medium">
                                                                            Auto-Send (SMTP)
                                                                        </Badge>
                                                                    )}
                                                                </div>
                                                                <p className="text-[11px] text-muted-foreground line-clamp-2">
                                                                    {template.description}
                                                                </p>
                                                                {template.subject && (
                                                                    <p className="text-[10px] text-muted-foreground/80 truncate">
                                                                        Subject: {template.subject}
                                                                    </p>
                                                                )}
                                                            </div>
                                                            <div className="flex flex-col items-end gap-1 shrink-0 pt-0.5">
                                                                <Switch
                                                                    checked={isRequired}
                                                                    onCheckedChange={(checked) => handleToggleEmailTemplateApproval(template.id, checked)}
                                                                    disabled={savingApprovalSettings}
                                                                />
                                                                <span className="text-[9px] font-medium text-muted-foreground">
                                                                    {isRequired ? "Staged" : "Auto"}
                                                                </span>
                                                            </div>
                                                        </div>
                                                    );
                                                })}
                                        </div>
                                    )}
                                </div>

                            {/* ADMIN APPROVAL NOTIFICATIONS */}
                            <div className="p-4 rounded-xl border border-border/40 bg-muted/10 space-y-3">
                                <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3">
                                    <div className="space-y-0.5">
                                        <Label className="text-xs font-semibold text-foreground flex items-center gap-2">
                                            <BellRing className="h-3.5 w-3.5 text-primary" />
                                            Admin Notifications for Pending Approvals
                                        </Label>
                                        <p className="text-[11px] text-muted-foreground">
                                            Automatically alert administrators when an action (Plex library access changes or staged emails) enters the Action Approval Queue requiring review.
                                        </p>
                                    </div>
                                    <Switch
                                        checked={approvalSettings.notifyAdminOnPendingApproval}
                                        onCheckedChange={(checked) => handleToggleApprovalSetting("notifyAdminOnPendingApproval", checked)}
                                        disabled={savingApprovalSettings}
                                    />
                                </div>

                                {approvalSettings.notifyAdminOnPendingApproval && (
                                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-2 border-t border-border/30">
                                        <div className="flex items-center justify-between p-3 rounded-lg bg-background/50 border border-border/40">
                                            <div className="space-y-0.5 pr-2">
                                                <div className="text-xs font-medium text-foreground flex items-center gap-1.5">
                                                    <span>🤖</span> Discord Alerts
                                                </div>
                                                <p className="text-[10px] text-muted-foreground">
                                                    Post rich embeds to your configured Discord status/request channel or webhook.
                                                </p>
                                            </div>
                                            <Switch
                                                checked={approvalSettings.adminApprovalDiscordNotify}
                                                onCheckedChange={(checked) => handleToggleApprovalSetting("adminApprovalDiscordNotify", checked)}
                                                disabled={savingApprovalSettings}
                                            />
                                        </div>

                                        <div className="flex items-center justify-between p-3 rounded-lg bg-background/50 border border-border/40">
                                            <div className="space-y-0.5 pr-2">
                                                <div className="text-xs font-medium text-foreground flex items-center gap-1.5">
                                                    <Mail className="h-3 w-3 text-emerald-700 dark:text-emerald-400" />
                                                    Admin Email Alerts
                                                </div>
                                                <p className="text-[10px] text-muted-foreground">
                                                    Dispatch email alerts via SMTP to all Administrator and Super User accounts.
                                                </p>
                                            </div>
                                            <Switch
                                                checked={approvalSettings.adminApprovalEmailNotify}
                                                onCheckedChange={(checked) => handleToggleApprovalSetting("adminApprovalEmailNotify", checked)}
                                                disabled={savingApprovalSettings}
                                            />
                                        </div>
                                    </div>
                                )}
                            </div>
                        </CardContent>
                    </Card>

                    {/* FILTER & BULK ACTIONS BAR */}
                    <div className="flex flex-wrap items-center justify-between gap-3 p-3 bg-card dark:bg-[#121218] border border-border/50 rounded-xl">
                        <div className="flex flex-wrap items-center gap-2">
                            <span className="text-xs text-muted-foreground font-semibold">Filter Status:</span>
                            <div className="flex items-center gap-1">
                                {(["PENDING", "APPROVED", "REJECTED", "ALL"] as const).map(st => (
                                    <Button
                                        key={st}
                                        type="button"
                                        size="sm"
                                        variant={approvalFilterStatus === st ? "default" : "outline"}
                                        onClick={() => setApprovalFilterStatus(st)}
                                        className="h-7 px-2.5 text-[11px] font-semibold"
                                    >
                                        {st === "PENDING" ? `Pending (${approvalCounts.pendingCount})` : st}
                                    </Button>
                                ))}
                            </div>
                            <span className="text-xs text-muted-foreground font-semibold ml-2">Type:</span>
                            <Select value={approvalFilterType} onValueChange={(val: any) => setApprovalFilterType(val)}>
                                <SelectTrigger className="h-7 w-[150px] text-[11px] bg-background/60">
                                    <SelectValue placeholder="All Types" />
                                </SelectTrigger>
                                <SelectContent>
                                    <SelectItem value="ALL">All Types</SelectItem>
                                    <SelectItem value="EMAIL">✉️ Outgoing Emails</SelectItem>
                                    <SelectItem value="PLEX_ACCESS_GRANT">🟢 Plex Grants</SelectItem>
                                    <SelectItem value="PLEX_ACCESS_REVOKE">🔴 Plex Revocations</SelectItem>
                                </SelectContent>
                            </Select>
                        </div>

                        {approvalFilterStatus === "PENDING" && approvals.length > 0 && (() => {
                            const pendingEmailIds = approvals.filter(a => a.status === "PENDING" && a.type === "EMAIL").map(a => a.id);
                            return (
                                <div className="flex flex-wrap items-center gap-2">
                                    {pendingEmailIds.length > 0 && (
                                        <Button
                                            type="button"
                                            size="sm"
                                            variant="outline"
                                            disabled={loadingApprovals}
                                            onClick={() => handleBulkRestageEmails(pendingEmailIds)}
                                            title="Re-render all pending template emails with the latest template layout"
                                            className="h-7 px-2.5 text-[11px] font-semibold border-sky-500/40 text-sky-700 dark:text-sky-400 hover:bg-sky-500/10 gap-1.5"
                                        >
                                            <RefreshCw className="h-3.5 w-3.5" />
                                            Re-render Emails ({pendingEmailIds.length})
                                        </Button>
                                    )}
                                    <Button
                                        type="button"
                                        size="sm"
                                        variant="outline"
                                        disabled={loadingApprovals}
                                        onClick={() => {
                                            const pendingIds = approvals.filter(a => a.status === "PENDING").map(a => a.id);
                                            setSelectedApprovalIds(pendingIds);
                                            handleBulkApprove(pendingIds);
                                        }}
                                        className="h-7 px-2.5 text-[11px] font-semibold border-emerald-500/40 text-emerald-700 dark:text-emerald-400 hover:bg-emerald-500/10 gap-1.5"
                                    >
                                        <CheckCheck className="h-3.5 w-3.5" />
                                        Approve All ({approvals.filter(a => a.status === "PENDING").length})
                                    </Button>
                                    <Button
                                        type="button"
                                        size="sm"
                                        variant="outline"
                                        disabled={loadingApprovals}
                                        onClick={() => {
                                            const pendingIds = approvals.filter(a => a.status === "PENDING").map(a => a.id);
                                            setSelectedApprovalIds(pendingIds);
                                            handleBulkReject(pendingIds);
                                        }}
                                        className="h-7 px-2.5 text-[11px] font-semibold border-rose-500/40 text-rose-700 dark:text-rose-400 hover:bg-rose-500/10 gap-1.5"
                                    >
                                        <XCircle className="h-3.5 w-3.5" />
                                        Reject All
                                    </Button>
                                </div>
                            );
                        })()}
                    </div>

                    {/* APPROVAL ITEMS LIST */}
                    {loadingApprovals ? (
                        <div className="flex flex-col items-center justify-center p-12 space-y-3 bg-card dark:bg-[#121218] border border-border/40 rounded-xl">
                            <Loader2 className="h-8 w-8 animate-spin text-primary" />
                            <p className="text-xs text-muted-foreground font-medium">Loading approval queue...</p>
                        </div>
                    ) : approvals.length === 0 ? (
                        <Card className="bg-card dark:bg-[#121218] border-border/40 p-12 text-center">
                            <div className="flex flex-col items-center justify-center space-y-2 max-w-sm mx-auto">
                                <div className="h-12 w-12 rounded-full bg-emerald-500/10 flex items-center justify-center border border-emerald-500/30 text-emerald-700 dark:text-emerald-400">
                                    <Check className="h-6 w-6" />
                                </div>
                                <h4 className="text-sm font-bold text-foreground">Queue is Clear</h4>
                                <p className="text-xs text-muted-foreground">
                                    No actions match your current filter ({approvalFilterStatus.toLowerCase()}). New Plex modifications or outgoing emails requiring approval will appear here.
                                </p>
                            </div>
                        </Card>
                    ) : (
                        <div className="space-y-3">
                            {approvals.map((item) => {
                                const isPending = item.status === "PENDING";
                                const isApproved = item.status === "APPROVED";
                                const isRejected = item.status === "REJECTED";
                                const isEmail = item.type === "EMAIL";
                                const isPlexGrant = item.type === "PLEX_ACCESS_GRANT";
                                const isPlexRevoke = item.type === "PLEX_ACCESS_REVOKE";

                                return (
                                    <Card
                                        key={item.id}
                                        className={`transition-all duration-200 border ${
                                            isPending 
                                                ? "border-amber-500/40 bg-amber-500/5 hover:border-amber-500/60" 
                                                : isApproved 
                                                    ? "border-emerald-500/30 bg-emerald-500/5 hover:border-emerald-500/50" 
                                                    : "border-rose-500/30 bg-rose-500/5 hover:border-rose-500/50"
                                        }`}
                                    >
                                        <CardContent className="pt-5 pb-5">
                                            <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4">
                                                <div className="space-y-1.5 flex-1 min-w-0">
                                                    <div className="flex flex-wrap items-center gap-2">
                                                        {isEmail ? (
                                                            <Badge variant="outline" className="bg-blue-500/10 text-blue-700 dark:text-blue-400 border-blue-500/30 gap-1 text-[11px] font-bold">
                                                                <Mail className="h-3 w-3" /> Outgoing Email
                                                            </Badge>
                                                        ) : isPlexGrant ? (
                                                            <Badge variant="outline" className="bg-emerald-500/10 text-emerald-700 dark:text-emerald-400 border-emerald-500/30 gap-1 text-[11px] font-bold">
                                                                <FolderCheck className="h-3 w-3" /> Plex Share Grant
                                                            </Badge>
                                                        ) : isPlexRevoke ? (
                                                            <Badge variant="outline" className="bg-rose-500/10 text-rose-700 dark:text-rose-400 border-rose-500/30 gap-1 text-[11px] font-bold">
                                                                <XCircle className="h-3 w-3" /> Plex Share Revoke
                                                            </Badge>
                                                        ) : (
                                                            <Badge variant="outline" className="bg-sky-500/10 text-sky-700 dark:text-sky-400 border-sky-500/30 gap-1 text-[11px] font-bold">
                                                                <Shield className="h-3 w-3" /> {item.type}
                                                            </Badge>
                                                        )}

                                                        <Badge
                                                            variant="outline"
                                                            className={`text-[10px] font-black uppercase px-2 py-0.5 ${
                                                                isPending 
                                                                    ? "bg-amber-500/20 text-amber-800 dark:text-amber-300 border-amber-500/50" 
                                                                    : isApproved 
                                                                        ? "bg-emerald-500/20 text-emerald-800 dark:text-emerald-300 border-emerald-500/50" 
                                                                        : "bg-rose-500/20 text-rose-800 dark:text-rose-300 border-rose-500/50"
                                                            }`}
                                                        >
                                                            {item.status}
                                                        </Badge>

                                                        <span className="text-[11px] text-muted-foreground ml-auto sm:ml-0">
                                                            {format(new Date(item.createdAt), "MMM d, yyyy h:mm a")}
                                                        </span>
                                                    </div>

                                                    <h5 className="font-bold text-sm text-foreground break-words">{item.title}</h5>

                                                    {item.description && (
                                                        <p className="text-xs text-muted-foreground break-words">{item.description}</p>
                                                    )}

                                                    <div className="flex flex-wrap items-center gap-3 text-[11px] text-muted-foreground pt-1">
                                                        {item.targetUser && (
                                                            <span><strong>User:</strong> {item.targetUser}</span>
                                                        )}
                                                        {item.targetEmail && (
                                                            <span><strong>Email:</strong> {item.targetEmail}</span>
                                                        )}
                                                        {isApproved && (
                                                            <span className="text-emerald-700 dark:text-emerald-400 font-medium">
                                                                ✓ Approved by {item.approvedBy || "Admin"} on {item.approvedAt ? format(new Date(item.approvedAt), "MMM d, h:mm a") : "N/A"}
                                                            </span>
                                                        )}
                                                        {isRejected && (
                                                            <span className="text-rose-700 dark:text-rose-400 font-medium">
                                                                ✕ Rejected by {item.approvedBy || "Admin"}{item.rejectionReason ? `: ${item.rejectionReason}` : ""}
                                                            </span>
                                                        )}
                                                    </div>
                                                </div>

                                                {/* Action Buttons */}
                                                <div className="flex flex-wrap items-center gap-2 shrink-0">
                                                    {isEmail && (
                                                        <>
                                                            <Button
                                                                type="button"
                                                                size="sm"
                                                                variant="outline"
                                                                onClick={() => setEmailPreviewApproval(item)}
                                                                className="h-8 px-2.5 text-xs font-semibold gap-1.5 hover:bg-muted/30"
                                                            >
                                                                <Eye className="h-3.5 w-3.5 text-primary" />
                                                                Preview
                                                            </Button>
                                                            <Button
                                                                type="button"
                                                                size="sm"
                                                                variant="outline"
                                                                onClick={() => handleRestageEmail(item.id)}
                                                                disabled={processingApprovalId === item.id}
                                                                title={
                                                                    isPending
                                                                        ? "Re-render this staged email using the latest template"
                                                                        : "Re-render with the latest template and stage a new pending email"
                                                                }
                                                                className="h-8 px-2.5 text-xs font-semibold text-sky-700 dark:text-sky-400 border-sky-500/40 hover:bg-sky-500/10 gap-1.5 active:scale-95"
                                                            >
                                                                <RefreshCw className={`h-3.5 w-3.5 ${processingApprovalId === item.id ? "animate-spin" : ""}`} />
                                                                {isPending ? "Re-render" : "Re-render & Restage"}
                                                            </Button>
                                                        </>
                                                    )}

{isPending && (
                                                        <>
                                                            <Button
                                                                type="button"
                                                                size="sm"
                                                                variant="outline"
                                                                onClick={() => handleNotifyAdmins(item.id)}
                                                                disabled={processingApprovalId === item.id}
                                                                title="Dispatch notification email and Discord alert to administrators"
                                                                className="h-8 px-2.5 text-xs font-semibold text-amber-700 dark:text-amber-400 border-amber-500/30 hover:bg-amber-500/10 gap-1.5 active:scale-95"
                                                            >
                                                                <BellRing className="h-3.5 w-3.5" />
                                                                Alert Admin
                                                            </Button>
                                                            <Button
                                                                type="button"
                                                                size="sm"
                                                                onClick={() => handleApproveItem(item.id)}
                                                                disabled={processingApprovalId === item.id}
                                                                className="h-8 px-3 text-xs font-bold bg-emerald-600 hover:bg-emerald-500 text-white gap-1.5 shadow-sm active:scale-95"
                                                            >
                                                                {processingApprovalId === item.id ? (
                                                                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                                                                ) : (
                                                                    <Check className="h-3.5 w-3.5" />
                                                                )}
                                                                Approve
                                                            </Button>
                                                            <Button
                                                                type="button"
                                                                size="sm"
                                                                variant="outline"
                                                                onClick={() => handleRejectItem(item.id)}
                                                                disabled={processingApprovalId === item.id}
                                                                className="h-8 px-3 text-xs font-bold border-rose-500/40 text-rose-700 dark:text-rose-400 hover:bg-rose-500/10 gap-1.5 active:scale-95"
                                                            >
                                                                <XCircle className="h-3.5 w-3.5" />
                                                                Reject
                                                            </Button>
                                                        </>
                                                    )}
                                                </div>
                                            </div>
                                        </CardContent>
                                    </Card>
                                );
                            })}
                        </div>
                    )}
                </TabsContent>

                {/* ========================================================================= */}
                {/* TAB 6: SENT EMAIL AUDIT LOG (AUTOMATIC VS APPROVED & SENT) */}
                {/* ========================================================================= */}
                <TabsContent value="sent-emails" className="space-y-6 animate-in fade-in-50 duration-200">
                    <SentEmailAuditLog onCountChange={(count) => setSentEmailsTotalCount(count)} />
                </TabsContent>

                {/* ========================================================================= */}
                {/* TAB 7: CLOUDFLARE ACCESS & EDGE SECURITY POLICY PATHS */}
                {/* ========================================================================= */}
                <TabsContent value="cloudflare" className="space-y-6 animate-in fade-in-50 duration-200">
                    <CloudflarePolicyCard />
                </TabsContent>
            </Tabs>

            {/* ========================================================================= */}
            {/* MANAGE PLEX LIBRARIES MODAL */}
            {/* ========================================================================= */}
            {libModalUser && (
                <div className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-center justify-center p-4 animate-in fade-in duration-200">
                    <Card className="w-full max-w-lg bg-card dark:bg-[#121218] border-border/60 shadow-2xl">
                        <CardHeader className="pb-3 border-b border-border/40">
                            <CardTitle className="flex items-center gap-2 text-lg font-bold text-primary">
                                <Layers className="h-5 w-5 text-primary" /> Manage Plex Libraries
                            </CardTitle>
                            <CardDescription>
                                Select which server library sections are shared with <strong>{libModalUser.username}</strong> ({libModalUser.email}).
                            </CardDescription>
                        </CardHeader>
                        <CardContent className="space-y-4 pt-4">
                            {pendingTrialActivation && (
                                <div className="text-xs text-blue-800 dark:text-blue-300 bg-blue-500/10 dark:bg-blue-950/40 border border-blue-500/40 p-3 rounded-xl flex items-center justify-between gap-2">
                                    <div className="flex items-center gap-2">
                                        <Sparkles className="h-4 w-4 text-blue-700 dark:text-blue-400 shrink-0" />
                                        <span>
                                            <strong>{getActivationTypeLabel(pendingTrialActivation.type)}:</strong> Select the Plex libraries to share with <strong>{libModalUser.username}</strong> to activate access.
                                        </span>
                                    </div>
                                    <Badge variant="outline" className="bg-blue-500/20 text-blue-900 dark:text-blue-200 border-blue-500/40 text-[10px] shrink-0">
                                        Activation Step
                                    </Badge>
                                </div>
                            )}

                            {libSuccessMsg && (
                                <div className="text-xs text-emerald-700 dark:text-emerald-400 bg-emerald-500/10 dark:bg-emerald-950/40 border border-emerald-500/40 dark:border-emerald-800/40 p-3 rounded-lg flex items-center gap-2">
                                    <CheckCircle2 className="h-4 w-4 shrink-0" />
                                    <span>{libSuccessMsg}</span>
                                </div>
                            )}
                            {libErrMsg && (
                                <div className="text-xs text-red-700 dark:text-red-400 bg-red-500/10 dark:bg-red-950/40 border border-red-500/40 dark:border-red-800/40 p-3 rounded-lg flex items-center gap-2">
                                    <XCircle className="h-4 w-4 shrink-0" />
                                    <span>{libErrMsg}</span>
                                </div>
                            )}

                            {loadingUserLibs && (
                                <div className="flex items-center justify-center gap-2 p-3 text-xs text-muted-foreground bg-primary/5 rounded-xl border border-primary/20 animate-pulse">
                                    <Loader2 className="h-4 w-4 animate-spin text-primary" />
                                    <span>Fetching current shared libraries from Plex...</span>
                                </div>
                            )}

                            <div className="flex items-center justify-between text-xs">
                                <span className="text-muted-foreground font-semibold">
                                    {allUniqueKeys.filter(k => {
                                        const [srvId, secId] = k.split(":");
                                        const matchedSec = serverLibraries.find(s => s.serverId === srvId)?.sections?.find((s: any) => String(s.id) === secId || (s.key && String(s.key) === secId));
                                        return isSectionSelected(srvId, secId, matchedSec?.key);
                                    }).length} of {totalLibrariesCount} libraries selected
                                </span>
                                <div className="flex gap-2">
                                    <Button 
                                        type="button" 
                                        variant="outline" 
                                        size="sm" 
                                        className="h-7 text-xs px-2"
                                        onClick={handleSelectAllSections}
                                    >
                                        Select All
                                    </Button>
                                    <Button 
                                        type="button" 
                                        variant="outline" 
                                        size="sm" 
                                        className="h-7 text-xs px-2"
                                        onClick={handleDeselectAllSections}
                                    >
                                        Clear All
                                    </Button>
                                    <Button 
                                        type="button" 
                                        variant="ghost" 
                                        size="sm" 
                                        className="h-7 text-xs px-2 text-muted-foreground hover:text-foreground"
                                        disabled={loadingLibraries}
                                        onClick={loadLibraries}
                                        title="Rescan libraries from Plex"
                                    >
                                        <RefreshCw className={`h-3.5 w-3.5 mr-1 ${loadingLibraries ? 'animate-spin' : ''}`} />
                                        Rescan
                                    </Button>
                                </div>
                            </div>

                            <div className="max-h-[50vh] overflow-y-auto space-y-4 pr-1">
                                {serverLibraries.length === 0 ? (
                                    <div className="text-xs text-muted-foreground p-6 text-center border border-dashed border-border/40 rounded-xl bg-muted/10 space-y-3">
                                        <p>No Plex servers or libraries found. Ensure your Admin Plex Token is connected.</p>
                                        <Button 
                                            type="button" 
                                            variant="outline" 
                                            size="sm" 
                                            disabled={loadingLibraries}
                                            onClick={loadLibraries}
                                            className="text-xs h-8 border-primary/30 text-primary hover:bg-primary/10"
                                        >
                                            {loadingLibraries ? <Loader2 className="h-3.5 w-3.5 animate-spin mr-1.5" /> : <RefreshCw className="h-3.5 w-3.5 mr-1.5" />}
                                            Rescan Plex for Libraries
                                        </Button>
                                    </div>
                                ) : (
                                    serverLibraries.map((server) => {
                                        const serverSections = server.sections || [];
                                        const serverSelectedCount = serverSections.filter((sec: any) => 
                                            isSectionSelected(server.serverId, sec.id, sec.key)
                                        ).length;
                                        const allServerSelected = serverSections.length > 0 && serverSelectedCount === serverSections.length;

                                        return (
                                            <div key={server.serverId} className="space-y-2.5 p-3.5 bg-muted/10 rounded-xl border border-border/40">
                                                <div className="flex items-center justify-between pb-2 border-b border-border/30">
                                                    <div className="flex items-center gap-2">
                                                        <Server className="h-4 w-4 text-primary shrink-0" />
                                                        <span className="font-bold text-xs text-foreground">{server.serverName || "Plex Server"}</span>
                                                        <Badge variant="outline" className="text-[10px] px-1.5 py-0 bg-background/50">
                                                            {serverSelectedCount}/{serverSections.length} Shared
                                                        </Badge>
                                                    </div>
                                                    <Button
                                                        type="button"
                                                        variant="ghost"
                                                        size="sm"
                                                        className="h-6 px-2 text-[11px] text-muted-foreground hover:text-foreground"
                                                        onClick={() => handleToggleAllServerSections(server.serverId, !allServerSelected)}
                                                    >
                                                        {allServerSelected ? "Deselect All" : "Select All"}
                                                    </Button>
                                                </div>

                                                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                                                    {serverSections.map((sec: any) => {
                                                        const uniqueKey = `${server.serverId}:${sec.id}`;
                                                        const isChecked = isSectionSelected(server.serverId, sec.id, sec.key);
                                                        return (
                                                            <div 
                                                                key={uniqueKey} 
                                                                onClick={() => handleToggleUserSection(server.serverId, sec.id, sec.key)}
                                                                className={`flex items-center justify-between p-2.5 rounded-lg border text-xs cursor-pointer transition-all ${
                                                                    isChecked 
                                                                        ? "bg-primary/15 border-primary/50 text-foreground font-semibold shadow-sm" 
                                                                        : "bg-background/40 border-border/30 text-muted-foreground hover:text-foreground hover:bg-background/70"
                                                                }`}
                                                            >
                                                                <div className="flex items-center gap-2.5 min-w-0">
                                                                    <input 
                                                                        type="checkbox"
                                                                        checked={isChecked}
                                                                        onChange={() => {}}
                                                                        className="rounded border-border text-primary focus:ring-primary h-3.5 w-3.5 pointer-events-none shrink-0"
                                                                    />
                                                                    <div className="min-w-0">
                                                                        <span className="font-semibold block truncate">{sec.title}</span>
                                                                        <span className="text-[9px] text-muted-foreground uppercase">{sec.type}</span>
                                                                    </div>
                                                                </div>
                                                                <Badge variant="outline" className="text-[9px] px-1 py-0 shrink-0 ml-1 text-muted-foreground">
                                                                    #{sec.key || sec.id}
                                                                </Badge>
                                                            </div>
                                                        );
                                                    })}
                                                </div>
                                            </div>
                                        );
                                    })
                                )}
                            </div>

                            <div className="flex gap-2 justify-end pt-3 border-t border-border/40">
                                <Button type="button" variant="outline" onClick={() => { setLibModalUser(null); setPendingTrialActivation(null); setShowActivationPrompt(false); }}>
                                    Cancel
                                </Button>
                                <Button 
                                    type="button" 
                                    disabled={savingUserLibs}
                                    onClick={handleSaveUserLibraries}
                                    className="font-bold bg-primary hover:bg-primary/90 text-primary-foreground transition-all hover:ring-2 hover:ring-primary/40 active:scale-95"
                                >
                                    {savingUserLibs ? <Loader2 className="h-4 w-4 animate-spin mr-2" /> : <Check className="h-4 w-4 mr-2" />}
                                    {pendingTrialActivation 
                                        ? `Grant Access & Start ${getActivationTypeLabel(pendingTrialActivation.type)}`
                                        : "Save & Sync to Plex"
                                    }
                                </Button>
                            </div>
                        </CardContent>
                    </Card>
                </div>
            )}

            {/* ========================================================================= */}
            {/* SUSPENDED USER ACTIVATION PROMPT MODAL */}
            {/* ========================================================================= */}
            {showActivationPrompt && libModalUser && (
                <div className="fixed inset-0 z-[60] bg-black/85 backdrop-blur-md flex items-center justify-center p-4 animate-in fade-in duration-200">
                    <Card className="w-full max-w-lg bg-card dark:bg-[#121218] border-border/70 shadow-2xl overflow-hidden">
                        <CardHeader className="pb-3 border-b border-border/40 bg-muted/20">
                            <div className="flex items-center gap-2.5">
                                <div className="p-2 rounded-xl bg-amber-500/10 border border-amber-500/30 text-amber-700 dark:text-amber-400">
                                    <ShieldAlert className="h-5 w-5" />
                                </div>
                                <div>
                                    <CardTitle className="text-base font-bold text-foreground">
                                        Activate Suspended User?
                                    </CardTitle>
                                    <CardDescription className="text-xs mt-0.5">
                                        <strong>{libModalUser.username}</strong> is currently <Badge variant="outline" className="text-[10px] px-1.5 py-0 border-amber-500/40 text-amber-700 dark:text-amber-400 uppercase font-bold">{libModalUser.status}</Badge>. Library access cannot be granted on Plex while suspended.
                                    </CardDescription>
                                </div>
                            </div>
                        </CardHeader>
                        <CardContent className="space-y-4 pt-4">
                            <p className="text-xs text-muted-foreground">
                                Please select how you would like to activate this user before submitting their granted library access:
                            </p>

                            <div className="space-y-2">
                                {/* Option 1: Full Activation (Approved) */}
                                <div 
                                    onClick={() => setSelectedActivationType("APPROVED")}
                                    className={`p-3 rounded-xl border cursor-pointer transition-all flex items-start gap-3 ${
                                        selectedActivationType === "APPROVED"
                                            ? "bg-emerald-500/10 dark:bg-emerald-950/30 border-emerald-500/60 ring-1 ring-emerald-500/40"
                                            : "bg-background/40 border-border/40 hover:bg-background/70"
                                    }`}
                                >
                                    <input 
                                        type="radio" 
                                        name="activation_type" 
                                        checked={selectedActivationType === "APPROVED"} 
                                        onChange={() => setSelectedActivationType("APPROVED")}
                                        className="mt-0.5 text-emerald-500 focus:ring-emerald-500"
                                    />
                                    <div className="min-w-0 flex-1">
                                        <div className="flex items-center gap-2">
                                            <CheckCircle2 className="h-4 w-4 text-emerald-700 dark:text-emerald-400" />
                                            <span className="text-xs font-bold text-foreground">Full Activation (Approved)</span>
                                            <Badge className="bg-emerald-500/20 text-emerald-700 dark:text-emerald-400 text-[10px] px-1.5 py-0 border border-emerald-500/30">Permanent</Badge>
                                        </div>
                                        <p className="text-[11px] text-muted-foreground mt-1">
                                            Activate account permanently with no expiration date. Immediately enables selected libraries on Plex.
                                        </p>
                                    </div>
                                </div>

                                {/* Option 2: Default Free Trial from Settings */}
                                <div 
                                    onClick={() => setSelectedActivationType("TRIAL")}
                                    className={`p-3 rounded-xl border cursor-pointer transition-all flex items-start gap-3 ${
                                        selectedActivationType === "TRIAL"
                                            ? "bg-blue-500/10 dark:bg-blue-950/30 border-blue-500/60 ring-1 ring-blue-500/40"
                                            : "bg-background/40 border-border/40 hover:bg-background/70"
                                    }`}
                                >
                                    <input 
                                        type="radio" 
                                        name="activation_type" 
                                        checked={selectedActivationType === "TRIAL"} 
                                        onChange={() => setSelectedActivationType("TRIAL")}
                                        className="mt-0.5 text-blue-500 focus:ring-blue-500"
                                    />
                                    <div className="min-w-0 flex-1">
                                        <div className="flex items-center gap-2">
                                            <Timer className="h-4 w-4 text-blue-700 dark:text-blue-400" />
                                            <span className="text-xs font-bold text-foreground">Default Free Trial</span>
                                            <Badge className="bg-blue-500/20 text-blue-700 dark:text-blue-400 text-[10px] px-1.5 py-0 border border-blue-500/30">
                                                {paymentSettings.defaultTrialDays || 14} Days
                                            </Badge>
                                        </div>
                                        <p className="text-[11px] text-muted-foreground mt-1">
                                            Place user on the standard {paymentSettings.defaultTrialDays || 14}-day trial period configured in Settings. Automatically suspends when trial time runs out.
                                        </p>
                                    </div>
                                </div>

                                {/* Option 3: Custom Trial (X Days) */}
                                <div 
                                    onClick={() => setSelectedActivationType("CUSTOM_TRIAL")}
                                    className={`p-3 rounded-xl border cursor-pointer transition-all flex flex-col gap-2 ${
                                        selectedActivationType === "CUSTOM_TRIAL"
                                            ? "bg-cyan-500/10 dark:bg-cyan-950/30 border-cyan-500/60 ring-1 ring-cyan-500/40"
                                            : "bg-background/40 border-border/40 hover:bg-background/70"
                                    }`}
                                >
                                    <div className="flex items-start gap-3 w-full">
                                        <input 
                                            type="radio" 
                                            name="activation_type" 
                                            checked={selectedActivationType === "CUSTOM_TRIAL"} 
                                            onChange={() => setSelectedActivationType("CUSTOM_TRIAL")}
                                            className="mt-0.5 text-cyan-500 focus:ring-cyan-500"
                                        />
                                        <div className="min-w-0 flex-1">
                                            <div className="flex items-center gap-2">
                                                <SlidersHorizontal className="h-4 w-4 text-cyan-700 dark:text-cyan-400" />
                                                <span className="text-xs font-bold text-foreground">Custom X-Day Trial</span>
                                                <Badge className="bg-cyan-500/20 text-cyan-700 dark:text-cyan-400 text-[10px] px-1.5 py-0 border border-cyan-500/30">
                                                    {activationPromptCustomDays} Days
                                                </Badge>
                                            </div>
                                            <p className="text-[11px] text-muted-foreground mt-1">
                                                Specify an exact custom number of days for this user's trial period.
                                            </p>
                                        </div>
                                    </div>
                                    {selectedActivationType === "CUSTOM_TRIAL" && (
                                        <div className="mt-2 pt-2 border-t border-cyan-500/20 flex flex-wrap items-center gap-2 pl-7" onClick={(e) => e.stopPropagation()}>
                                            <Label className="text-xs font-semibold text-foreground shrink-0">Duration:</Label>
                                            <Input 
                                                type="number" 
                                                min={1} 
                                                max={365} 
                                                value={activationPromptCustomDays} 
                                                onChange={(e) => setActivationPromptCustomDays(Math.max(1, parseInt(e.target.value, 10) || 1))}
                                                className="h-7 w-20 text-center font-bold bg-background/80 text-xs"
                                            />
                                            <span className="text-xs text-muted-foreground">Days</span>
                                            <div className="flex gap-1 ml-auto">
                                                {[3, 5, 7, 14, 21, 30].map(d => (
                                                    <Button
                                                        key={d}
                                                        type="button"
                                                        variant="ghost"
                                                        size="sm"
                                                        className={`h-6 px-1.5 text-[10px] ${activationPromptCustomDays === d ? 'bg-cyan-500/20 text-cyan-800 dark:text-cyan-300 font-bold' : 'text-muted-foreground hover:text-foreground'}`}
                                                        onClick={() => setActivationPromptCustomDays(d)}
                                                    >
                                                        {d}d
                                                    </Button>
                                                ))}
                                            </div>
                                        </div>
                                    )}
                                </div>

                                {/* Option 4: 30-Day Subscription */}
                                <div 
                                    onClick={() => setSelectedActivationType("30_DAYS")}
                                    className={`p-3 rounded-xl border cursor-pointer transition-all flex items-start gap-3 ${
                                        selectedActivationType === "30_DAYS"
                                            ? "bg-sky-500/10 dark:bg-sky-950/30 border-sky-500/60 ring-1 ring-sky-500/40"
                                            : "bg-background/40 border-border/40 hover:bg-background/70"
                                    }`}
                                >
                                    <input 
                                        type="radio" 
                                        name="activation_type" 
                                        checked={selectedActivationType === "30_DAYS"} 
                                        onChange={() => setSelectedActivationType("30_DAYS")}
                                        className="mt-0.5 text-sky-500 focus:ring-sky-500"
                                    />
                                    <div className="min-w-0 flex-1">
                                        <div className="flex items-center gap-2">
                                            <Calendar className="h-4 w-4 text-sky-700 dark:text-sky-400" />
                                            <span className="text-xs font-bold text-foreground">30-Day Subscription</span>
                                            <Badge className="bg-sky-500/20 text-sky-700 dark:text-sky-400 text-[10px] px-1.5 py-0 border border-sky-500/30">30 Days</Badge>
                                        </div>
                                        <p className="text-[11px] text-muted-foreground mt-1">
                                            Grant 30 days of active subscription access from today, and enable selected libraries on Plex.
                                        </p>
                                    </div>
                                </div>

                                {/* Option 5: Rest of Year */}
                                <div 
                                    onClick={() => setSelectedActivationType("REST_OF_YEAR")}
                                    className={`p-3 rounded-xl border cursor-pointer transition-all flex items-start gap-3 ${
                                        selectedActivationType === "REST_OF_YEAR"
                                            ? "bg-emerald-500/10 dark:bg-emerald-950/30 border-emerald-500/60 ring-1 ring-emerald-500/40"
                                            : "bg-background/40 border-border/40 hover:bg-background/70"
                                    }`}
                                >
                                    <input 
                                        type="radio" 
                                        name="activation_type" 
                                        checked={selectedActivationType === "REST_OF_YEAR"} 
                                        onChange={() => setSelectedActivationType("REST_OF_YEAR")}
                                        className="mt-0.5 text-emerald-500 focus:ring-emerald-500"
                                    />
                                    <div className="min-w-0 flex-1">
                                        <div className="flex items-center gap-2">
                                            <Calendar className="h-4 w-4 text-emerald-700 dark:text-emerald-400" />
                                            <span className="text-xs font-bold text-foreground">Rest of {new Date().getFullYear()}</span>
                                            <Badge className="bg-emerald-500/20 text-emerald-700 dark:text-emerald-400 text-[10px] px-1.5 py-0 border border-emerald-500/30">Annual</Badge>
                                        </div>
                                        <p className="text-[11px] text-muted-foreground mt-1">
                                            Grant active subscription access through December 31, {new Date().getFullYear()}, and enable selected libraries on Plex.
                                        </p>
                                    </div>
                                </div>

                                {/* Option 6: Keep Suspended (Save Libraries Only) */}
                                <div 
                                    onClick={() => setSelectedActivationType("KEEP_SUSPENDED")}
                                    className={`p-3 rounded-xl border cursor-pointer transition-all flex items-start gap-3 ${
                                        selectedActivationType === "KEEP_SUSPENDED"
                                            ? "bg-amber-500/10 dark:bg-amber-950/30 border-amber-500/60 ring-1 ring-amber-500/40"
                                            : "bg-background/40 border-border/40 hover:bg-background/70"
                                    }`}
                                >
                                    <input 
                                        type="radio" 
                                        name="activation_type" 
                                        checked={selectedActivationType === "KEEP_SUSPENDED"} 
                                        onChange={() => setSelectedActivationType("KEEP_SUSPENDED")}
                                        className="mt-0.5 text-amber-500 focus:ring-amber-500"
                                    />
                                    <div className="min-w-0 flex-1">
                                        <div className="flex items-center gap-2">
                                            <PauseCircle className="h-4 w-4 text-amber-700 dark:text-amber-400" />
                                            <span className="text-xs font-bold text-foreground">Keep Suspended (Save Libraries Only)</span>
                                            <Badge className="bg-amber-500/20 text-amber-700 dark:text-amber-400 text-[10px] px-1.5 py-0 border border-amber-500/30">No Access</Badge>
                                        </div>
                                        <p className="text-[11px] text-muted-foreground mt-1">
                                            Save these library preferences to the database only. Do not activate the user or grant access on Plex.
                                        </p>
                                    </div>
                                </div>
                            </div>

                            <div className="flex gap-2 justify-end pt-3 border-t border-border/40">
                                <Button 
                                    type="button" 
                                    variant="outline" 
                                    disabled={savingUserLibs}
                                    onClick={() => setShowActivationPrompt(false)}
                                >
                                    Back
                                </Button>
                                <Button 
                                    type="button" 
                                    disabled={savingUserLibs}
                                    onClick={() => executeSaveUserLibraries(
                                        pendingLibSaveKeys, 
                                        selectedActivationType, 
                                        selectedActivationType === "CUSTOM_TRIAL" ? activationPromptCustomDays : (selectedActivationType === "TRIAL" ? (paymentSettings.defaultTrialDays || 14) : undefined)
                                    )}
                                    className="font-bold bg-primary hover:bg-primary/90 text-primary-foreground transition-all active:scale-95"
                                >
                                    {savingUserLibs ? <Loader2 className="h-4 w-4 animate-spin mr-2" /> : <Check className="h-4 w-4 mr-2" />}
                                    Confirm & Proceed
                                </Button>
                            </div>
                        </CardContent>
                    </Card>
                </div>
            )}

            {/* ========================================================================= */}
            {/* MANAGE TRIAL / SUBSCRIPTION TIMER MODAL */}
            {/* ========================================================================= */}
            {subModalUser && (
                <div className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-center justify-center p-4 animate-in fade-in duration-200">
                    <Card className="w-full max-w-md bg-card dark:bg-[#121218] border-border/60 shadow-2xl max-h-[90vh] flex flex-col">
                        <CardHeader className="pb-3 border-b border-border/40 shrink-0">
                            <CardTitle className="flex items-center gap-2 text-lg font-bold text-blue-700 dark:text-blue-400">
                                <Timer className="h-5 w-5 text-blue-700 dark:text-blue-400" /> Trial & Subscription Controls
                            </CardTitle>
                            <CardDescription>
                                Set access timers, extend subscriptions, or suspend access for <strong>{subModalUser.username}</strong>.
                            </CardDescription>
                        </CardHeader>
                        <CardContent className="space-y-4 pt-4 overflow-y-auto flex-1">
                            {subSuccessMsg && (
                                <div className="text-xs text-emerald-700 dark:text-emerald-400 bg-emerald-500/10 dark:bg-emerald-950/40 border border-emerald-500/40 dark:border-emerald-800/40 p-3 rounded-lg flex items-center gap-2">
                                    <CheckCircle2 className="h-4 w-4 shrink-0" />
                                    <span>{subSuccessMsg}</span>
                                </div>
                            )}
                            {subErrMsg && (
                                <div className="text-xs text-red-700 dark:text-red-400 bg-red-500/10 dark:bg-red-950/40 border border-red-500/40 dark:border-red-800/40 p-3 rounded-lg flex items-center gap-2">
                                    <XCircle className="h-4 w-4 shrink-0" />
                                    <span>{subErrMsg}</span>
                                </div>
                            )}

                            <div className="p-3 rounded-xl bg-muted/20 border border-border/40 space-y-2 text-xs">
                                <div className="flex justify-between items-center">
                                    <span className="text-muted-foreground">Current Status:</span>
                                    <span className="font-bold text-foreground">{subModalUser.status}</span>
                                </div>
                                <div className="flex justify-between items-center">
                                    <span className="text-muted-foreground">Membership Tier:</span>
                                    <span className="font-semibold text-foreground">
                                        {subModalUser.membershipTier === "TIER_2_VIP" ? "🛡️ Tier 2: Managed Support" : subModalUser.membershipTier === "TRIAL" ? "⏱️ Trial Pass" : "⭐ Tier 1: Regular Member"}
                                    </span>
                                </div>
                                <div className="flex justify-between items-center">
                                    <span className="text-muted-foreground">Plan Cadence:</span>
                                    {(() => {
                                        const isModalUserTier2 = subModalUser.membershipTier === "TIER_2_VIP";
                                        const modalYearlyPrice = isModalUserTier2 
                                            ? (paymentSettings.tier2YearlyPrice ?? 240) 
                                            : (paymentSettings.yearlyPrice ?? 180);
                                        const modalMonthlyPrice = isModalUserTier2 
                                            ? (paymentSettings.tier2MonthlyPrice ?? 25) 
                                            : (paymentSettings.monthlyPrice ?? 17.50);
                                        return (
                                            <Select 
                                                value={subModalUser.subscriptionCadence || "YEARLY"} 
                                                onValueChange={(val: "YEARLY" | "MONTHLY") => handleUpdateCadence(subModalUser.id, val)}
                                            >
                                                <SelectTrigger className="h-7 text-xs w-44 bg-background/80 font-semibold">
                                                    <SelectValue />
                                                </SelectTrigger>
                                                <SelectContent>
                                                    <SelectItem value="YEARLY">Annual (${modalYearlyPrice}/yr)</SelectItem>
                                                    <SelectItem value="MONTHLY">Monthly (${modalMonthlyPrice}/mo)</SelectItem>
                                                </SelectContent>
                                            </Select>
                                        );
                                    })()}
                                </div>
                                {subModalUser.trialEndsAt && (
                                    <div className="flex justify-between">
                                        <span className="text-muted-foreground">Trial Expires:</span>
                                        <span className="font-bold text-blue-700 dark:text-blue-400">{format(new Date(subModalUser.trialEndsAt), "MMM d, yyyy h:mm a")}</span>
                                    </div>
                                )}
                                {subModalUser.subscriptionEndsAt && (
                                    <div className="flex justify-between">
                                        <span className="text-muted-foreground">Subscription Expires:</span>
                                        <span className="font-bold text-emerald-700 dark:text-emerald-400">{format(new Date(subModalUser.subscriptionEndsAt), "MMM d, yyyy")}</span>
                                    </div>
                                )}
                                {subModalUser.lastRenewalReminderSentAt && (
                                    <div className="flex justify-between">
                                        <span className="text-muted-foreground">Last Renewal Notice:</span>
                                        <span className="font-medium text-amber-700 dark:text-amber-400">{format(new Date(subModalUser.lastRenewalReminderSentAt), "MMM d, yyyy h:mm a")}</span>
                                    </div>
                                )}
                                <div className="flex justify-between items-center">
                                    <span className="text-muted-foreground">Last Login:</span>
                                    <span className="font-semibold text-foreground">
                                        {subModalUser.lastLogin ? format(new Date(subModalUser.lastLogin), "MMM d, yyyy h:mm a") : <span className="text-muted-foreground text-xs font-normal">Never logged in</span>}
                                    </span>
                                </div>
                                {subModalUser.accountCredit > 0 && (
                                    <div className="flex justify-between items-center p-2 rounded-lg bg-amber-500/10 border border-amber-500/20">
                                        <span className="text-amber-800 dark:text-amber-300 font-semibold flex items-center gap-1.5">
                                            <DollarSign className="h-3.5 w-3.5" /> Account Credit Balance:
                                        </span>
                                        <span className="font-bold text-amber-700 dark:text-amber-400 tabular-nums">${subModalUser.accountCredit.toFixed(2)}</span>
                                    </div>
                                )}
                                {subModalUser.lastPaymentAmount && (
                                    <div className="flex justify-between items-center text-xs">
                                        <span className="text-muted-foreground">Latest Payment Recorded:</span>
                                        <span className="font-medium text-foreground">
                                            ${subModalUser.lastPaymentAmount.toFixed(2)}
                                            {subModalUser.lastPaymentDate ? ` (${format(new Date(subModalUser.lastPaymentDate), "MMM d, yyyy")})` : ""}
                                            {subModalUser.lastPaymentProvider ? ` via ${subModalUser.lastPaymentProvider}` : ""}
                                        </span>
                                    </div>
                                )}

                                {/* ASSIGNED ADD-ONS MANAGEMENT */}
                                <div className="pt-2 border-t border-border/30 space-y-2">
                                    <div className="flex items-center justify-between">
                                        <span className="text-muted-foreground font-semibold flex items-center gap-1.5">
                                            <Zap className="h-3.5 w-3.5 text-amber-700 dark:text-amber-400" />
                                            Active Add-ons & Profile Perks:
                                        </span>
                                    </div>
                                    <div className="space-y-1.5">
                                        {adminAddonsCatalog
                                            .filter((addon: any) => addon.isAvailable !== false && !addon.comingSoon && addon.status !== "coming_soon")
                                            .map((addon: any) => {
                                                let userAddonList: string[] = [];
                                                try {
                                                    if (subModalUser.enabledAddons) userAddonList = JSON.parse(subModalUser.enabledAddons);
                                                } catch {}
                                                const isEnabled = userAddonList.includes(addon.id);
                                                const isToggling = togglingAddonUserId === `${subModalUser.id}:${addon.id}`;
                                                return (
                                                    <div key={addon.id} className="flex items-center justify-between p-2 rounded-lg bg-background/60 border border-border/40 text-xs">
                                                        <div className="space-y-0.5 min-w-0 pr-2">
                                                            <div className="flex items-center gap-1.5">
                                                                <span className="font-semibold text-foreground truncate">{addon.name}</span>
                                                                {addon.isFree ? (
                                                                    <Badge variant="outline" className="text-[9px] px-1 py-0 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400 border-emerald-500/30">Free</Badge>
                                                                ) : (
                                                                    <Badge variant="outline" className="text-[9px] px-1 py-0 bg-amber-500/10 text-amber-700 dark:text-amber-400 border-amber-500/30">${addon.price}/mo</Badge>
                                                                )}
                                                            </div>
                                                            <p className="text-[10px] text-muted-foreground line-clamp-1">{addon.description}</p>
                                                        </div>
                                                        <div className="flex items-center gap-1.5 shrink-0">
                                                            {isToggling && <Loader2 className="h-3 w-3 animate-spin text-amber-700 dark:text-amber-400" />}
                                                            <Switch 
                                                                checked={isEnabled}
                                                                disabled={isToggling}
                                                                onCheckedChange={(checked) => handleToggleUserAddon(subModalUser.id, addon.id, checked)}
                                                            />
                                                        </div>
                                                    </div>
                                                );
                                            })}
                                    </div>
                                </div>
                            </div>

                            {/* DISCORD ACCOUNT BINDING */}
                            <div className="p-3 rounded-xl bg-sky-500/5 border border-sky-500/20 space-y-2.5">
                                <div className="flex items-center justify-between">
                                    <span className="text-xs font-bold text-sky-800 dark:text-sky-300 flex items-center gap-1.5">
                                        <Gamepad2 className="h-4 w-4 text-sky-700 dark:text-sky-400" /> Discord Account Binding
                                    </span>
                                    {subModalUser.discordId ? (
                                        <Badge variant="outline" className="text-[10px] bg-sky-500/10 text-sky-800 dark:text-sky-300 border-sky-500/30 gap-1 font-semibold">
                                            <CheckCircle2 className="h-3 w-3 text-emerald-700 dark:text-emerald-400" /> Linked
                                        </Badge>
                                    ) : (
                                        <Badge variant="outline" className="text-[10px] bg-muted/40 text-muted-foreground border-border/40 font-semibold">
                                            Not Linked
                                        </Badge>
                                    )}
                                </div>

                                {discordLinkMsg && (
                                    <div className="text-[11px] text-emerald-700 dark:text-emerald-400 bg-emerald-500/10 dark:bg-emerald-950/40 border border-emerald-500/40 dark:border-emerald-800/40 p-2 rounded-lg flex items-center gap-1.5">
                                        <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
                                        <span>{discordLinkMsg}</span>
                                    </div>
                                )}
                                {discordLinkErr && (
                                    <div className="text-[11px] text-red-700 dark:text-red-400 bg-red-500/10 dark:bg-red-950/40 border border-red-500/40 dark:border-red-800/40 p-2 rounded-lg flex items-center gap-1.5">
                                        <XCircle className="h-3.5 w-3.5 shrink-0" />
                                        <span>{discordLinkErr}</span>
                                    </div>
                                )}

                                {subModalUser.discordId ? (
                                    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 pt-1 border-t border-sky-500/20">
                                        <div className="flex items-center gap-2 min-w-0">
                                            {subModalUser.discordAvatar ? (
                                                <img src={subModalUser.discordAvatar} alt="" className="w-7 h-7 rounded-full border border-sky-500/30 shrink-0 object-cover" />
                                            ) : (
                                                <div className="w-7 h-7 rounded-full bg-sky-500/20 border border-sky-500/30 flex items-center justify-center text-sky-800 dark:text-sky-300 text-xs font-bold shrink-0">
                                                    {(subModalUser.discordUsername || "D").charAt(0).toUpperCase()}
                                                </div>
                                            )}
                                            <div className="min-w-0">
                                                <p className="text-xs font-bold text-foreground truncate">
                                                    @{subModalUser.discordUsername || "Discord User"}
                                                </p>
                                                <p className="text-[10px] text-muted-foreground font-mono truncate">
                                                    Snowflake: {subModalUser.discordId}
                                                </p>
                                            </div>
                                        </div>
                                        <div className="flex items-center gap-1.5 shrink-0">
                                            <Button
                                                type="button"
                                                size="sm"
                                                variant="outline"
                                                disabled={discordLinkLoading}
                                                onClick={() => handleAdminSyncUserDiscordRole(subModalUser.id)}
                                                className="h-7 px-2 text-[11px] bg-sky-500/10 text-sky-800 dark:text-sky-300 border-sky-500/30 hover:bg-sky-500/20 cursor-pointer"
                                                title="Push current status and assign Discord roles"
                                            >
                                                {discordLinkLoading ? <Loader2 className="h-3 w-3 animate-spin" /> : <RefreshCw className="h-3 w-3 mr-1" />}
                                                Sync Role
                                            </Button>
                                            <Button
                                                type="button"
                                                size="sm"
                                                variant="outline"
                                                disabled={discordLinkLoading}
                                                onClick={() => handleAdminUnlinkUserDiscord(subModalUser.id)}
                                                className="h-7 px-2 text-[11px] bg-red-500/10 text-red-800 dark:text-red-300 border-red-500/30 hover:bg-red-500/20 cursor-pointer"
                                                title="Unlink Discord account"
                                            >
                                                <Trash2 className="h-3 w-3 mr-1" />
                                                Unlink
                                            </Button>
                                        </div>
                                    </div>
                                ) : (
                                    <div className="space-y-2 pt-1 border-t border-sky-500/20">
                                        <p className="text-[11px] text-muted-foreground">
                                            Link this member to their Discord handle (@username or Snowflake ID):
                                        </p>
                                        <div className="flex items-center gap-1.5">
                                            <div className="relative flex-1">
                                                <span className="absolute left-2.5 top-1/2 -translate-y-1/2 text-[11px] text-muted-foreground font-mono">@</span>
                                                <Input
                                                    placeholder="username or Snowflake ID"
                                                    value={adminDiscordInput}
                                                    onChange={(e) => setAdminDiscordInput(e.target.value)}
                                                    className="h-8 pl-6 text-xs bg-background/80"
                                                    disabled={discordLinkLoading}
                                                    onKeyDown={(e) => {
                                                        if (e.key === "Enter") {
                                                            e.preventDefault();
                                                            handleAdminLinkUserDiscord(subModalUser.id);
                                                        }
                                                    }}
                                                />
                                            </div>
                                            <Button
                                                type="button"
                                                size="sm"
                                                disabled={discordLinkLoading || !adminDiscordInput.trim()}
                                                onClick={() => handleAdminLinkUserDiscord(subModalUser.id)}
                                                className="h-8 text-xs font-bold bg-sky-600 hover:bg-sky-500 text-white shrink-0 cursor-pointer"
                                            >
                                                {discordLinkLoading ? <Loader2 className="h-3 w-3 animate-spin mr-1" /> : <Gamepad2 className="h-3 w-3 mr-1" />}
                                                Link Discord
                                            </Button>
                                        </div>
                                    </div>
                                )}
                            </div>

                            {showCustomTrialScreen ? (
                                <div className="space-y-4 p-4 rounded-xl bg-muted/20 border border-cyan-500/30 animate-in fade-in zoom-in-95 duration-150">
                                    <div className="flex items-center justify-between pb-2 border-b border-border/30">
                                        <div className="flex items-center gap-2">
                                            <div className="p-1.5 rounded-lg bg-cyan-500/10 border border-cyan-500/30 text-cyan-700 dark:text-cyan-400">
                                                <SlidersHorizontal className="h-4 w-4" />
                                            </div>
                                            <div>
                                                <h4 className="text-xs font-bold text-foreground">Custom Trial Duration</h4>
                                                <p className="text-[10px] text-muted-foreground">Specify exact number of trial days</p>
                                            </div>
                                        </div>
                                        <Button
                                            type="button"
                                            variant="ghost"
                                            size="sm"
                                            className="h-7 px-2 text-xs text-muted-foreground hover:text-foreground"
                                            onClick={() => setShowCustomTrialScreen(false)}
                                        >
                                            Back
                                        </Button>
                                    </div>

                                    <div className="space-y-2">
                                        <Label className="text-xs font-semibold text-foreground">Number of Days</Label>
                                        <div className="flex items-center gap-2">
                                            <Input
                                                type="number"
                                                min={1}
                                                max={365}
                                                value={customTrialDaysInput}
                                                onChange={(e) => setCustomTrialDaysInput(Math.max(1, parseInt(e.target.value, 10) || 1))}
                                                className="h-9 text-sm font-bold bg-background/80 w-28 text-center"
                                            />
                                            <span className="text-xs text-muted-foreground font-medium">Days from today</span>
                                        </div>
                                        <p className="text-[11px] text-muted-foreground">
                                            Trial will expire on: <strong className="text-cyan-700 dark:text-cyan-400">{format(new Date(Date.now() + customTrialDaysInput * 24 * 60 * 60 * 1000), "MMM d, yyyy h:mm a")}</strong>
                                        </p>
                                    </div>

                                    {/* Quick select presets */}
                                    <div className="space-y-1.5">
                                        <span className="text-[10px] font-bold uppercase tracking-wider text-muted-foreground">Quick Presets</span>
                                        <div className="flex flex-wrap gap-1.5">
                                            {[3, 5, 7, 10, 14, 21, 30].map(days => (
                                                <Button
                                                    key={days}
                                                    type="button"
                                                    variant="outline"
                                                    size="sm"
                                                    className={`h-7 px-2.5 text-xs ${customTrialDaysInput === days ? 'bg-cyan-500/20 border-cyan-500 text-cyan-800 dark:text-cyan-300 font-bold' : 'border-border/40 text-muted-foreground hover:text-foreground'}`}
                                                    onClick={() => setCustomTrialDaysInput(days)}
                                                >
                                                    {days} Days
                                                </Button>
                                            ))}
                                        </div>
                                    </div>

                                    <div className="flex gap-2 justify-end pt-3 border-t border-border/30">
                                        <Button
                                            type="button"
                                            variant="outline"
                                            size="sm"
                                            disabled={subActionLoading}
                                            onClick={() => setShowCustomTrialScreen(false)}
                                        >
                                            Cancel
                                        </Button>
                                        <Button
                                            type="button"
                                            size="sm"
                                            disabled={subActionLoading || customTrialDaysInput < 1}
                                            className="bg-cyan-600 hover:bg-cyan-500 text-white font-bold transition-all active:scale-95"
                                            onClick={() => handleSetTrialOrSub("CUSTOM_TRIAL", customTrialDaysInput)}
                                        >
                                            {subActionLoading ? <Loader2 className="h-3.5 w-3.5 animate-spin mr-1.5" /> : <Check className="h-3.5 w-3.5 mr-1.5" />}
                                            Apply {customTrialDaysInput}-Day Trial
                                        </Button>
                                    </div>
                                </div>
                            ) : (
                                <div className="space-y-2">
                                    <Label className="text-xs font-bold text-muted-foreground uppercase tracking-wider">Quick Actions</Label>
                                    <div className="grid grid-cols-2 gap-2">
                                        <Button 
                                            type="button" 
                                            variant="outline" 
                                            disabled={subActionLoading}
                                            className="h-9 text-xs font-semibold justify-start gap-2 border-blue-500/30 hover:bg-blue-500/10 text-blue-700 dark:text-blue-400"
                                            onClick={() => handleSetTrialOrSub("TRIAL", paymentSettings.defaultTrialDays || 14)}
                                            title={`Apply default ${paymentSettings.defaultTrialDays || 14}-day trial configured in Settings`}
                                        >
                                            <Timer className="h-3.5 w-3.5" /> {paymentSettings.defaultTrialDays || 14}-Day Trial
                                        </Button>

                                        <Button 
                                            type="button" 
                                            variant="outline" 
                                            disabled={subActionLoading}
                                            className="h-9 text-xs font-semibold justify-start gap-2 border-cyan-500/30 hover:bg-cyan-500/10 text-cyan-700 dark:text-cyan-400"
                                            onClick={() => setShowCustomTrialScreen(true)}
                                            title="Specify custom amount of trial days"
                                        >
                                            <SlidersHorizontal className="h-3.5 w-3.5" /> X-Day Trial
                                        </Button>

                                        <Button 
                                            type="button" 
                                            variant="outline" 
                                            disabled={subActionLoading}
                                            className="h-9 text-xs font-semibold justify-start gap-2 border-sky-500/30 hover:bg-sky-500/10 text-sky-700 dark:text-sky-400"
                                            onClick={() => handleSetTrialOrSub("30_DAYS")}
                                        >
                                            <Calendar className="h-3.5 w-3.5" /> 30-Day Subscription
                                        </Button>

                                        <Button 
                                            type="button" 
                                            variant="outline" 
                                            disabled={subActionLoading}
                                            className="h-9 text-xs font-semibold justify-start gap-2 border-emerald-500/30 hover:bg-emerald-500/10 text-emerald-700 dark:text-emerald-400"
                                            onClick={() => handleSetTrialOrSub("REST_OF_YEAR")}
                                        >
                                            <Calendar className="h-3.5 w-3.5" /> Rest of {new Date().getFullYear()}
                                        </Button>

                                        <Button 
                                            type="button" 
                                            variant="outline" 
                                            disabled={subActionLoading}
                                            className="h-9 text-xs font-semibold justify-start gap-2 border-emerald-500/30 hover:bg-emerald-500/10 text-emerald-700 dark:text-emerald-400"
                                            onClick={() => handleSetTrialOrSub("1_YEAR")}
                                        >
                                            <CheckCircle2 className="h-3.5 w-3.5" /> Add 1 Full Year
                                        </Button>

                                        <Button 
                                            type="button" 
                                            variant="outline" 
                                            disabled={subActionLoading}
                                            className="h-9 text-xs font-semibold justify-start gap-2 border-emerald-500/30 hover:bg-emerald-500/10 text-emerald-700 dark:text-emerald-400"
                                            onClick={() => handleSetTrialOrSub("PERMANENT")}
                                        >
                                            <Sparkles className="h-3.5 w-3.5" /> Permanent Access
                                        </Button>

                                        <Button 
                                            type="button" 
                                            variant="outline" 
                                            disabled={subActionLoading}
                                            className="h-9 text-xs font-semibold justify-start gap-2 border-amber-500/30 hover:bg-amber-500/10 text-amber-700 dark:text-amber-400"
                                            onClick={handleMarkUserConverted}
                                        >
                                            <Trophy className="h-3.5 w-3.5 text-amber-700 dark:text-amber-400" /> Mark Converted
                                        </Button>

                                        <Button 
                                            type="button" 
                                            variant="outline" 
                                            disabled={subActionLoading}
                                            className="h-9 text-xs font-semibold justify-start gap-2 border-red-500/30 hover:bg-red-500/10 text-red-700 dark:text-red-400"
                                            onClick={() => handleSetTrialOrSub("SUSPENDED")}
                                        >
                                            <ShieldAlert className="h-3.5 w-3.5" /> Suspend Access
                                        </Button>

                                        <Button 
                                            type="button" 
                                            variant="outline" 
                                            disabled={subActionLoading}
                                            className="h-9 text-xs font-semibold justify-start gap-2 border-orange-500/30 hover:bg-orange-500/10 text-orange-700 dark:text-orange-400"
                                            onClick={() => handleSetTrialOrSub("EXPIRED")}
                                        >
                                            <AlertTriangle className="h-3.5 w-3.5" /> Mark Expired
                                        </Button>
                                    </div>
                                </div>
                            )}

                            <div className="flex justify-end pt-2">
                                <Button type="button" variant="outline" onClick={() => setSubModalUser(null)}>
                                    Close
                                </Button>
                            </div>
                        </CardContent>
                    </Card>
                </div>
            )}

            {/* ========================================================================= */}
            {/* ADMIN RESET USER PASSWORD MODAL */}
            {/* ========================================================================= */}
            {resetModalUserId && (
                <div className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-center justify-center p-4 animate-in fade-in duration-200">
                    <Card className="w-full max-w-md bg-card dark:bg-[#121218] border-border/60 shadow-2xl">
                        <CardHeader>
                            <CardTitle className="flex items-center gap-2 text-lg font-bold text-amber-500">
                                <KeyRound className="h-5 w-5 text-amber-500" /> Admin Reset User Password
                            </CardTitle>
                            <CardDescription>
                                Set a new password for <strong>{users.find(u => u.id === resetModalUserId)?.username}</strong>.
                            </CardDescription>
                        </CardHeader>
                        <CardContent>
                            <form 
                                onSubmit={handleAdminResetPassword} 
                                className="space-y-4"
                                autoComplete="off"
                                data-1p-ignore="true"
                                data-lpignore="true"
                            >
                                {adminResetMsg && (
                                    <div className="text-xs text-emerald-700 dark:text-emerald-400 bg-emerald-500/10 dark:bg-emerald-950/40 border border-emerald-500/40 dark:border-emerald-800/40 p-3 rounded-lg flex items-center gap-2">
                                        <CheckCircle2 className="h-4 w-4 shrink-0" />
                                        <span>{adminResetMsg}</span>
                                    </div>
                                )}
                                {adminResetErr && (
                                    <div className="text-xs text-red-700 dark:text-red-400 bg-red-500/10 dark:bg-red-950/40 border border-red-500/40 dark:border-red-800/40 p-3 rounded-lg flex items-center gap-2">
                                        <XCircle className="h-4 w-4 shrink-0" />
                                        <span>{adminResetErr}</span>
                                    </div>
                                )}
                                <div className="space-y-1.5">
                                    <Label className="text-xs font-semibold">New Password</Label>
                                    <Input 
                                        type="password" required 
                                        value={adminNewPass}
                                        onChange={(e) => setAdminNewPass(e.target.value)}
                                        placeholder="Enter new user password"
                                        className="bg-background/60"
                                        autoComplete="new-password"
                                        data-1p-ignore="true"
                                        data-lpignore="true"
                                    />
                                </div>
                                <div className="flex gap-2 justify-end pt-2">
                                    <Button type="button" variant="outline" onClick={() => setResetModalUserId(null)}>
                                        Cancel
                                    </Button>
                                    <Button type="submit" disabled={adminResetLoading} className="bg-amber-600 hover:bg-amber-500 text-white font-semibold transition-all duration-200 hover:ring-2 hover:ring-amber-400/40 active:scale-95">
                                        {adminResetLoading ? <Loader2 className="h-4 w-4 animate-spin mr-2" /> : <CheckCircle2 className="h-4 w-4 mr-2" />}
                                        Save Password
                                    </Button>
                                </div>
                            </form>
                        </CardContent>
                    </Card>
                </div>
            )}

            {/* ========================================================================= */}
            {/* EMAIL PREVIEW MODAL */}
            {/* ========================================================================= */}
            {emailPreviewApproval && (() => {
                let p: any = {};
                try {
                    p = JSON.parse(emailPreviewApproval.payload);
                } catch {}

                return (
                    <div className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-center justify-center p-4 animate-in fade-in duration-200">
                        <Card className="w-full max-w-2xl bg-card dark:bg-[#121218] border-border/60 shadow-2xl flex flex-col max-h-[90vh]">
                            <CardHeader className="pb-3 border-b border-border/40 shrink-0">
                                <div className="flex items-center justify-between">
                                    <CardTitle className="flex items-center gap-2 text-base font-bold text-foreground">
                                        <Mail className="h-5 w-5 text-primary" />
                                        Preview Outgoing Email
                                    </CardTitle>
                                    <Button
                                        variant="ghost"
                                        size="sm"
                                        className="h-7 w-7 p-0"
                                        onClick={() => setEmailPreviewApproval(null)}
                                    >
                                        ✕
                                    </Button>
                                </div>
                                <CardDescription className="text-xs space-y-1 pt-1">
                                    <div><strong>Subject:</strong> {p.subject || emailPreviewApproval.title}</div>
                                    <div><strong>Recipient:</strong> {Array.isArray(p.to) ? p.to.join(", ") : p.to || emailPreviewApproval.targetEmail}</div>
                                    {p.templateId && <div><strong>Template:</strong> <code className="text-primary">{p.templateId}</code></div>}
                                </CardDescription>
                            </CardHeader>
                            <CardContent className="flex-1 overflow-y-auto p-4 space-y-3">
                                {p.html ? (
                                    <EmailPreviewFrame
                                        html={p.html}
                                        subject={p.subject || emailPreviewApproval.title}
                                        maxHeightClassName="max-h-[500px]"
                                    />
                                ) : (
                                    <div className="rounded-xl border border-border/40 bg-muted/40 dark:bg-black/30 p-4 overflow-x-auto min-h-[250px]">
                                        <pre className="text-xs whitespace-pre-wrap font-sans text-foreground">{p.text || "No preview content available."}</pre>
                                    </div>
                                )}
                            </CardContent>
                            <div className="p-4 border-t border-border/40 flex flex-wrap items-center justify-between gap-2 shrink-0 bg-card dark:bg-[#0d0d12]">
                                <div className="flex items-center gap-2">
                                    <Button
                                        type="button"
                                        variant="outline"
                                        size="sm"
                                        onClick={() => setEmailPreviewApproval(null)}
                                    >
                                        Close
                                    </Button>
                                    {emailPreviewApproval.type === "EMAIL" && (
                                        <Button
                                            type="button"
                                            size="sm"
                                            variant="outline"
                                            disabled={processingApprovalId === emailPreviewApproval.id}
                                            onClick={() => handleRestageEmail(emailPreviewApproval.id)}
                                            className="border-sky-500/40 text-sky-700 dark:text-sky-400 hover:bg-sky-500/10 font-semibold gap-1.5"
                                        >
                                            <RefreshCw className={`h-3.5 w-3.5 ${processingApprovalId === emailPreviewApproval.id ? "animate-spin" : ""}`} />
                                            {emailPreviewApproval.status === "PENDING" ? "Re-render" : "Re-render & Restage"}
                                        </Button>
                                    )}
                                </div>
                                {emailPreviewApproval.status === "PENDING" && (
                                    <div className="flex items-center gap-2">
                                        <Button
                                            type="button"
                                            size="sm"
                                            variant="outline"
                                            onClick={() => {
                                                handleRejectItem(emailPreviewApproval.id);
                                                setEmailPreviewApproval(null);
                                            }}
                                            className="border-rose-500/40 text-rose-700 dark:text-rose-400 hover:bg-rose-500/10 font-semibold"
                                        >
                                            Reject
                                        </Button>
                                        <Button
                                            type="button"
                                            size="sm"
                                            onClick={() => {
                                                handleApproveItem(emailPreviewApproval.id);
                                                setEmailPreviewApproval(null);
                                            }}
                                            className="bg-emerald-600 hover:bg-emerald-500 text-white font-semibold"
                                        >
                                            <Check className="h-3.5 w-3.5 mr-1.5" />
                                            Approve & Send Now
                                        </Button>
                                    </div>
                                )}
                            </div>
                        </Card>
                    </div>
                );
            })()}

            {/* BULK CUSTOM DATE EXPIRATION MODAL */}
            {showBulkCustomModal && (
                <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm animate-in fade-in duration-200">
                    <Card className="w-full max-w-md border-amber-500/30 bg-card dark:bg-[#0f0f13] text-foreground shadow-2xl relative overflow-hidden">
                        <div className="absolute top-0 left-0 right-0 h-1 bg-gradient-to-r from-amber-500 via-orange-500 to-amber-400" />
                        <CardHeader className="pb-3 pt-5">
                            <div className="flex items-center justify-between">
                                <div className="flex items-center gap-2.5">
                                    <div className="p-2 rounded-lg bg-amber-500/10 border border-amber-500/20 text-amber-700 dark:text-amber-400">
                                        <Calendar className="h-5 w-5" />
                                    </div>
                                    <div>
                                        <CardTitle className="text-base font-bold flex items-center gap-1.5">
                                            Bulk Set Subscription Expiration
                                        </CardTitle>
                                        <CardDescription className="text-xs text-muted-foreground mt-0.5">
                                            Applying to <span className="font-bold text-amber-800 dark:text-amber-300">{selectedUserIds.length} selected user{selectedUserIds.length === 1 ? "" : "s"}</span>
                                        </CardDescription>
                                    </div>
                                </div>
                                <Button
                                    variant="ghost"
                                    size="icon"
                                    className="h-7 w-7 text-muted-foreground hover:text-foreground"
                                    onClick={() => setShowBulkCustomModal(false)}
                                >
                                    <X className="h-4 w-4" />
                                </Button>
                            </div>
                        </CardHeader>
                        <CardContent className="space-y-4">
                            <div className="space-y-1.5">
                                <label className="text-xs font-semibold text-foreground/90">
                                    Subscription Expiration Date (Until 23:59:59)
                                </label>
                                <Input
                                    type="date"
                                    value={bulkCustomDate}
                                    onChange={(e) => setBulkCustomDate(e.target.value)}
                                    className="bg-muted/60 dark:bg-black/40 border-border/60 text-sm font-mono h-10"
                                    min={format(new Date(), "yyyy-MM-dd")}
                                />
                                <p className="text-[11px] text-muted-foreground">
                                    All selected users will be set to <span className="text-emerald-700 dark:text-emerald-400 font-semibold">APPROVED</span> status with active access until this date ends.
                                </p>
                            </div>

                            {/* Quick Presets */}
                            <div className="space-y-1.5 pt-1 border-t border-border/40">
                                <div className="text-[11px] font-semibold text-muted-foreground uppercase tracking-wider">
                                    Quick Presets
                                </div>
                                <div className="grid grid-cols-2 gap-2">
                                    <Button
                                        type="button"
                                        variant="outline"
                                        size="sm"
                                        className="h-8 text-xs font-medium border-amber-500/30 hover:bg-amber-500/10 text-amber-900 dark:text-amber-200 justify-start"
                                        onClick={() => {
                                            const now = new Date();
                                            setBulkCustomDate(format(new Date(now.getFullYear(), 11, 31), "yyyy-MM-dd"));
                                        }}
                                    >
                                        Dec 31, {new Date().getFullYear()} (End of Year)
                                    </Button>
                                    <Button
                                        type="button"
                                        variant="outline"
                                        size="sm"
                                        className="h-8 text-xs font-medium border-border/50 hover:bg-accent dark:hover:bg-white/5 text-foreground justify-start"
                                        onClick={() => {
                                            const now = new Date();
                                            setBulkCustomDate(format(new Date(now.getFullYear() + 1, 11, 31), "yyyy-MM-dd"));
                                        }}
                                    >
                                        Dec 31, {new Date().getFullYear() + 1}
                                    </Button>
                                    <Button
                                        type="button"
                                        variant="outline"
                                        size="sm"
                                        className="h-8 text-xs font-medium border-border/50 hover:bg-accent dark:hover:bg-white/5 text-foreground justify-start"
                                        onClick={() => {
                                            const d = new Date();
                                            d.setDate(d.getDate() + 90);
                                            setBulkCustomDate(format(d, "yyyy-MM-dd"));
                                        }}
                                    >
                                        +90 Days
                                    </Button>
                                    <Button
                                        type="button"
                                        variant="outline"
                                        size="sm"
                                        className="h-8 text-xs font-medium border-border/50 hover:bg-accent dark:hover:bg-white/5 text-foreground justify-start"
                                        onClick={() => {
                                            const d = new Date();
                                            d.setFullYear(d.getFullYear() + 1);
                                            setBulkCustomDate(format(d, "yyyy-MM-dd"));
                                        }}
                                    >
                                        +1 Year
                                    </Button>
                                </div>
                            </div>
                        </CardContent>
                        <CardFooter className="pt-2 pb-4 flex items-center justify-between border-t border-border/30 bg-muted/40 dark:bg-black/20">
                            <Button
                                type="button"
                                variant="ghost"
                                size="sm"
                                onClick={() => setShowBulkCustomModal(false)}
                            >
                                Cancel
                            </Button>
                            <Button
                                type="button"
                                size="sm"
                                disabled={bulkUpdating || !bulkCustomDate}
                                onClick={async () => {
                                    setShowBulkCustomModal(false);
                                    await handleBulkSetSubscription("CUSTOM", bulkCustomDate);
                                }}
                                className="bg-amber-500 hover:bg-amber-400 text-black font-bold shadow-md shadow-amber-500/20 gap-1.5 cursor-pointer"
                            >
                                {bulkUpdating ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Check className="h-3.5 w-3.5" />}
                                Apply to {selectedUserIds.length} User{selectedUserIds.length === 1 ? "" : "s"}
                            </Button>
                        </CardFooter>
                    </Card>
                </div>
            )}

            {/* ========================================================================= */}
            {/* CREDIT MEMBER REFERRAL MODAL */}
            {/* ========================================================================= */}
            {showCreditReferralModal && (() => {
                const selectedReferrer = users.find((u: any) => u.id === creditReferrerId);
                const selectedReferred = users.find((u: any) => u.id === creditReferredId);

                // Compute preview summary if referrer is selected
                let liveSummary = null;
                if (selectedReferrer) {
                    const existingRefs = (selectedReferrer.referrals || []).map((r: any) => ({ ...r }));
                    if (selectedReferred && !existingRefs.some((r: any) => r.id === selectedReferred.id)) {
                        existingRefs.push({
                            id: selectedReferred.id,
                            username: selectedReferred.username,
                            name: selectedReferred.name,
                            status: "APPROVED",
                            convertedAt: new Date()
                        });
                    }
                    liveSummary = calculateUserRenewalSummary({
                        user: {
                            ...selectedReferrer,
                            referrals: existingRefs,
                            referralBonusMonths: (selectedReferrer.referralBonusMonths || 0) + (creditBonusMonths || 0)
                        },
                        yearlyPrice: paymentSettings?.yearlyPrice ?? 180,
                        monthlyPrice: paymentSettings?.monthlyPrice ?? 17.50
                    });
                }

                return (
                    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm animate-in fade-in duration-200">
                        <Card className="w-full max-w-lg border-amber-500/35 bg-card dark:bg-[#0f0f15] text-foreground shadow-2xl relative overflow-hidden flex flex-col max-h-[90vh]">
                            <div className="absolute top-0 left-0 right-0 h-1.5 bg-gradient-to-r from-amber-500 via-amber-400 to-sky-500" />
                            <CardHeader className="pb-3 pt-5">
                                <div className="flex items-center justify-between">
                                    <div className="flex items-center gap-2.5">
                                        <div className="p-2.5 rounded-lg bg-amber-500/15 border border-amber-500/30 text-amber-700 dark:text-amber-400">
                                            <Gift className="h-5 w-5" />
                                        </div>
                                        <div>
                                            <CardTitle className="text-base font-bold flex items-center gap-1.5">
                                                Credit Member Referral
                                            </CardTitle>
                                            <CardDescription className="text-xs text-muted-foreground mt-0.5">
                                                Assign referral credit (+1 free month / $15 value) to an existing member.
                                            </CardDescription>
                                        </div>
                                    </div>
                                    <Button
                                        variant="ghost"
                                        size="icon"
                                        className="h-7 w-7 text-muted-foreground hover:text-foreground cursor-pointer"
                                        onClick={() => setShowCreditReferralModal(false)}
                                    >
                                        <X className="h-4 w-4" />
                                    </Button>
                                </div>
                            </CardHeader>

                            <CardContent className="space-y-4 overflow-y-auto flex-1 pr-2">
                                {creditSuccessMsg && (
                                    <div className="text-xs text-emerald-700 dark:text-emerald-400 bg-emerald-500/10 dark:bg-emerald-950/40 border border-emerald-500/40 dark:border-emerald-800/40 p-3 rounded-lg flex items-center gap-2">
                                        <CheckCircle2 className="h-4 w-4 shrink-0" />
                                        <span>{creditSuccessMsg}</span>
                                    </div>
                                )}
                                {creditErrMsg && (
                                    <div className="text-xs text-red-700 dark:text-red-400 bg-red-500/10 dark:bg-red-950/40 border border-red-500/40 dark:border-red-800/40 p-3 rounded-lg flex items-center gap-2">
                                        <XCircle className="h-4 w-4 shrink-0" />
                                        <span>{creditErrMsg}</span>
                                    </div>
                                )}

                                {/* Referrer dropdown */}
                                <div className="space-y-1.5">
                                    <Label className="text-xs font-semibold flex items-center gap-1.5">
                                        <Trophy className="h-3.5 w-3.5 text-amber-700 dark:text-amber-400" />
                                        Referring Member (Earns Reward)
                                    </Label>
                                    <select
                                        value={creditReferrerId}
                                        onChange={(e) => setCreditReferrerId(e.target.value)}
                                        className="w-full h-10 px-3 rounded-md bg-muted/60 dark:bg-black/50 border border-border/60 text-sm text-foreground focus:outline-none focus:ring-1 focus:ring-amber-500 font-medium cursor-pointer"
                                    >
                                        <option value="">-- Select Member to Reward --</option>
                                        {users.map((u: any) => {
                                            const exp = u.subscriptionEndsAt ? ` (Exp: ${format(new Date(u.subscriptionEndsAt), "MMM d, yyyy")})` : "";
                                            const count = (u.referrals || []).filter((r: any) => r.status === "APPROVED" || r.convertedAt).length;
                                            const countLabel = count > 0 ? ` [${count} converted]` : "";
                                            return (
                                                <option key={u.id} value={u.id}>
                                                    @{u.username} {u.name ? `(${u.name})` : ""} - {u.status} {exp}{countLabel}
                                                </option>
                                            );
                                        })}
                                    </select>
                                    <p className="text-[11px] text-muted-foreground">
                                        The existing member who invited a friend.
                                    </p>
                                </div>

                                {/* Referred friend dropdown */}
                                <div className="space-y-1.5">
                                    <Label className="text-xs font-semibold flex items-center gap-1.5">
                                        <UserCheck className="h-3.5 w-3.5 text-emerald-700 dark:text-emerald-400" />
                                        Referred Friend (Joined Member)
                                    </Label>
                                    <select
                                        value={creditReferredId}
                                        onChange={(e) => setCreditReferredId(e.target.value)}
                                        className="w-full h-10 px-3 rounded-md bg-muted/60 dark:bg-black/50 border border-border/60 text-sm text-foreground focus:outline-none focus:ring-1 focus:ring-amber-500 font-medium cursor-pointer"
                                    >
                                        <option value="">-- Select Invited Friend --</option>
                                        {users.filter((u: any) => u.id !== creditReferrerId).map((u: any) => {
                                            const isReferredAlready = u.referredBy ? ` (currently invited by @${u.referredBy.username})` : "";
                                            return (
                                                <option key={u.id} value={u.id}>
                                                    @{u.username} {u.name ? `(${u.name})` : ""} - {u.status}{isReferredAlready}
                                                </option>
                                            );
                                        })}
                                    </select>
                                    <p className="text-[11px] text-muted-foreground">
                                        The newly joined user who was invited.
                                    </p>
                                </div>

                                {/* Option: Immediately extend subscription date by +1 month */}
                                <div className="p-3 rounded-lg border border-amber-500/20 bg-amber-500/5 space-y-2">
                                    <label className="flex items-start gap-2.5 cursor-pointer">
                                        <input
                                            type="checkbox"
                                            checked={creditExtendExpiry}
                                            onChange={(e) => setCreditExtendExpiry(e.target.checked)}
                                            className="mt-0.5 rounded border-border bg-black text-amber-500 focus:ring-amber-400 cursor-pointer"
                                        />
                                        <div className="space-y-0.5">
                                            <span className="text-xs font-semibold text-foreground flex items-center gap-1.5">
                                                <Calendar className="h-3.5 w-3.5 text-amber-700 dark:text-amber-400" />
                                                Immediately extend referrer's subscription expiry date by +1 month
                                            </span>
                                            <p className="text-[11px] text-muted-foreground leading-relaxed">
                                                If checked, adds 30 days to their current expiration date right now. If unchecked, their expiration date remains as-is, and the referral reward will be automatically applied as a discount on their upcoming payment statement ($15 off annual or delayed monthly billing).
                                            </p>
                                        </div>
                                    </label>
                                </div>

                                {/* Optional Bonus Months */}
                                <div className="space-y-1.5">
                                    <Label className="text-xs font-semibold text-muted-foreground">
                                        Additional Bonus Months (Optional)
                                    </Label>
                                    <Input
                                        type="number"
                                        min={0}
                                        max={12}
                                        value={creditBonusMonths}
                                        onChange={(e) => setCreditBonusMonths(parseInt(e.target.value) || 0)}
                                        className="bg-muted/60 dark:bg-black/40 border-border/60 text-sm h-9"
                                        placeholder="0"
                                    />
                                    <p className="text-[11px] text-muted-foreground">
                                        Extra bonus reward months to award (beyond the 1 month for this friend).
                                    </p>
                                </div>

                                {/* Admin notes */}
                                <div className="space-y-1.5">
                                    <Label className="text-xs font-semibold text-muted-foreground">
                                        Admin Notes (Optional)
                                    </Label>
                                    <Input
                                        type="text"
                                        value={creditAdminNotes}
                                        onChange={(e) => setCreditAdminNotes(e.target.value)}
                                        className="bg-muted/60 dark:bg-black/40 border-border/60 text-sm h-9"
                                        placeholder="e.g. Manually verified friend invited in Discord"
                                    />
                                </div>

                                {/* LIVE REWARD & RENEWAL PREVIEW */}
                                {liveSummary && (
                                    <div className="p-3.5 rounded-xl border border-border/60 bg-muted/60 dark:bg-black/40 space-y-2.5">
                                        <div className="flex items-center justify-between text-xs">
                                            <span className="font-semibold text-amber-800 dark:text-amber-300 flex items-center gap-1.5">
                                                <Sparkles className="h-3.5 w-3.5 text-amber-700 dark:text-amber-400" /> Live Statement Preview
                                            </span>
                                            <Badge variant="outline" className="bg-amber-500/10 text-amber-800 dark:text-amber-300 border-amber-500/30 text-[10px] tabular-nums">
                                                {liveSummary.convertedReferralsCount} Converted ({liveSummary.convertedReferralsCount} Free Mo)
                                            </Badge>
                                        </div>

                                        <div className="grid grid-cols-2 gap-2 text-xs">
                                            <div className="p-2.5 rounded-lg bg-muted/50 dark:bg-white/5 border border-border/30">
                                                <div className="text-[10px] uppercase font-semibold text-muted-foreground">Annual Renewal</div>
                                                <div className="font-bold text-emerald-700 dark:text-emerald-400 text-sm mt-0.5 tabular-nums">
                                                    ${liveSummary.discountedYearlyPrice.toFixed(2)}
                                                    <span className="text-xs text-muted-foreground line-through ml-1.5 font-normal">
                                                        ${liveSummary.baseYearlyPrice.toFixed(2)}
                                                    </span>
                                                </div>
                                                <div className="text-[10px] text-amber-800 dark:text-amber-300 mt-0.5 tabular-nums">
                                                    -${liveSummary.rewardDiscountAmount.toFixed(2)} referral discount
                                                </div>
                                            </div>

                                            <div className="p-2.5 rounded-lg bg-muted/50 dark:bg-white/5 border border-border/30">
                                                <div className="text-[10px] uppercase font-semibold text-muted-foreground">Monthly Alternative</div>
                                                <div className="font-bold text-amber-800 dark:text-amber-300 text-sm mt-0.5">
                                                    {liveSummary.delayedMonthlyStartDate || "Delayed +1 mo"}
                                                </div>
                                                <div className="text-[10px] text-muted-foreground mt-0.5">
                                                    Starts after free month
                                                </div>
                                            </div>
                                        </div>

                                        <div className="text-[11px] text-muted-foreground border-t border-border/30 pt-2">
                                            "{liveSummary.reminderNoticeText}"
                                        </div>
                                    </div>
                                )}
                            </CardContent>

                            <CardFooter className="pt-2 pb-4 flex items-center justify-between border-t border-border/30 bg-muted/60 dark:bg-black/30 shrink-0">
                                <Button
                                    type="button"
                                    variant="ghost"
                                    size="sm"
                                    onClick={() => setShowCreditReferralModal(false)}
                                >
                                    Cancel
                                </Button>
                                <Button
                                    type="button"
                                    size="sm"
                                    disabled={submittingCredit || !creditReferrerId || !creditReferredId}
                                    onClick={handleSubmitCreditReferral}
                                    className="bg-primary hover:bg-primary/90 text-primary-foreground font-bold shadow-md gap-1.5 cursor-pointer active:scale-95"
                                >
                                    {submittingCredit ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Gift className="h-3.5 w-3.5" />}
                                    Grant Referral Credit
                                </Button>
                            </CardFooter>
                        </Card>
                    </div>
                );
            })()}

            {/* DISCORD MEMBER & ROLE MANAGER MODAL */}
            <DiscordMemberManagerModal
                isOpen={showDiscordModal}
                onClose={() => setShowDiscordModal(false)}
                portalarrUsers={users}
                onUserUpdated={() => loadUsers()}
            />

            {/* UNSAVED CHANGES FLOATING BAR & MODAL */}
            <UnsavedChangesPrompt
                hasUnsavedChanges={hasUnsavedChanges}
                unsavedSections={unsavedSections}
                onSave={handleSaveOnboardingDirect}
                onDiscard={handleDiscardAll}
                isSaving={savingSettings}
                customPendingNav={customPendingNav}
                onCancelPendingNav={() => setCustomPendingNav(null)}
            />
        </div>
    );
}