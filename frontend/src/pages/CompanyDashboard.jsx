import React, { useEffect, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { useDispatch, useSelector } from 'react-redux';
import { AnimatePresence, motion } from 'framer-motion';
import {
  MessageSquare,
  Plus,
  History,
  Mail,
  Send,
  Sparkles,
  Rocket,
  User,
  RefreshCw,
  CheckCircle2,
  AlertCircle,
  X,
  Inbox,
  Loader2,
  Users,
  Calendar,
  AlertTriangle,
  Info,
  Filter,
  Upload,
  ArrowLeft,
} from 'lucide-react';
import {
  loadCompanyConversations,
  setExternalAiSuggestion,
  loadAnnouncementHistory,
  createAnnouncementDraft,
  confirmAndSendAnnouncement,
  updateAnnouncementDraftFields,
  clearAnnouncementDraft,
  clearAnnouncementSendResult,
  resetCompanyWorkspaceState,
} from '../store/companySlice';
import {
  fetchGmailInboxApi,
  sendGmailReplyApi,
  generateGmailReplyDraftApi,
  getGoogleAuthUrlApi,
  getGoogleAuthStatusApi,
  fetchWorkspaceContactsApi,
  uploadWorkspaceContactsCsvApi,
} from '../services/api';
import {
  getActiveBusinessId,
  getActiveWorkspaceName,
  getLoggedInUser,
  isDemoUserAccount,
} from '../config/constants';
import SheetManagementPanel from '../components/SheetManagementPanel';
import CitationBadges from '../components/CitationBadges';
import CitationInspectorModal from '../components/CitationInspectorModal';

function formatInboxTime(isoString) {
  if (!isoString) return '';
  try {
    const d = new Date(isoString);
    return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  } catch {
    return '';
  }
}

function formatDateTime(isoString) {
  if (!isoString) return '—';
  try {
    const d = new Date(isoString);
    return d.toLocaleString([], {
      year: 'numeric',
      month: 'short',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return String(isoString);
  }
}

export default function CompanyDashboard() {
  const dispatch = useDispatch();
  const {
    conversations,
    announcementHistory,
    announcementHistoryStatus,
    announcementHistoryError,
    announcementDraft,
    announcementDraftStatus,
    announcementDraftError,
    announcementSendStatus,
    announcementSendError,
    announcementSendResult,
  } = useSelector((state) => state.company);

  // Right-Side Customer Inquiry Slide-Over Drawer State
  const location = useLocation();
  const navigate = useNavigate();
  const [isInquirySidebarOpen, setIsInquirySidebarOpen] = useState(() => {
    const t = new URLSearchParams(window.location.search).get('tab');
    return t === 'inquiry';
  });
  const [currentUser, setCurrentUser] = useState(() => getLoggedInUser());
  const isDemoUser = isDemoUserAccount(currentUser);
  const [activeBusinessId, setActiveBusinessId] = useState(() => getActiveBusinessId());
  const [activeWorkspaceName, setActiveWorkspaceName] = useState(
    () => getActiveWorkspaceName() || 'Workspace Customer Base'
  );

  // Google / Gmail Connection State
  const [googleAuthStatus, setGoogleAuthStatus] = useState({
    connected: false,
    user: null,
    loading: true,
  });
  const isGmailConnected = !isDemoUser && Boolean(googleAuthStatus.connected);

  // Bottom reply composer state (preserved on error)
  const [replyInput, setReplyInput] = useState('');

  // Mobile Messenger Navigation: false = show thread list, true = show active chatbox
  const [mobileThreadOpen, setMobileThreadOpen] = useState(false);

  // Workspace Contacts (Used by Announcements Modal & CSV upload modal)
  const [workspaceContacts, setWorkspaceContacts] = useState({
    filtered_contacts: [],
    filtered_count: 0,
    workspace_csv_contacts: [],
    workspace_csv_count: 0,
    has_csv_panel: false,
    panel_name: 'Workspace Customer Base',
  });
  const [contactUploadError, setContactUploadError] = useState(null);
  const [contactUploadSuccess, setContactUploadSuccess] = useState(null);
  const [isUploadingContactCsv, setIsUploadingContactCsv] = useState(false);
  const [showUploadContactsModal, setShowUploadContactsModal] = useState(false);
  const [selectedContactCsvFile, setSelectedContactCsvFile] = useState(null);

  // Primary Gmail Inbox Integration State
  const [gmailMessages, setGmailMessages] = useState([]);
  const [activeGmailMessage, setActiveGmailMessage] = useState(null);
  const [gmailLoading, setGmailLoading] = useState(false);
  const [gmailError, setGmailError] = useState(null);
  const [gmailSending, setGmailSending] = useState(false);
  const [gmailSendToast, setGmailSendToast] = useState(null);
  const [gmailRepliesByThread, setGmailRepliesByThread] = useState({});
  const [generatingGmailAiDraft, setGeneratingGmailAiDraft] = useState(false);
  const [gmailAiDraftsById, setGmailAiDraftsById] = useState({});
  const [gmailDraftError, setGmailDraftError] = useState(null);

  // Announcements Pop-up Modal & Natural-Language Bulk Send Prompt State
  const [showAnnouncementModal, setShowAnnouncementModal] = useState(false);
  const [announcementPrompt, setAnnouncementPrompt] = useState(
    'Bulk send an exclusive update to our workspace customer base.'
  );
  const [showAnnouncementHistoryModal, setShowAnnouncementHistoryModal] =
    useState(false);
  const [activeInquiryCitation, setActiveInquiryCitation] = useState(null);

  const threadEndRef = useRef(null);
  const replyInputRef = useRef(null);
  const activeGmailMessageIdRef = useRef(null);

  const loadWorkspaceContacts = async (targetWsId = activeBusinessId) => {
    if (!targetWsId) return;
    try {
      const data = await fetchWorkspaceContactsApi(targetWsId);
      setWorkspaceContacts(data);
      if (data.panel_name) {
        setActiveWorkspaceName(data.panel_name);
      }
    } catch {
      // ignore
    }
  };

  const handleOpenUploadContactsModal = () => {
    setContactUploadError(null);
    setContactUploadSuccess(null);
    setSelectedContactCsvFile(null);
    setShowUploadContactsModal(true);
  };

  const handleCsvContactUpload = async (file) => {
    if (!file || !activeBusinessId) return;
    setIsUploadingContactCsv(true);
    setContactUploadError(null);
    setContactUploadSuccess(null);
    try {
      const res = await uploadWorkspaceContactsCsvApi(activeBusinessId, file);
      setContactUploadSuccess(
        `Successfully imported ${res.imported_count} contact(s) (${res.duplicates_merged} duplicate(s) merged) into ${res.panel_name || activeWorkspaceName}.`
      );
      setSelectedContactCsvFile(null);
      await loadWorkspaceContacts(activeBusinessId);
    } catch (err) {
      setContactUploadError(
        err?.message || "The uploaded CSV file must contain an 'email' column."
      );
    } finally {
      setIsUploadingContactCsv(false);
    }
  };

  const handleConnectGmail = async () => {
    setGmailError(null);
    try {
      const url =
        !isDemoUserAccount(currentUser) && currentUser?.id
          ? await getGoogleAuthUrlApi(currentUser.id, {
              mode: 'link',
              userId: currentUser.id,
              workspaceId: activeBusinessId,
            })
          : await getGoogleAuthUrlApi('');
      window.location.href = url;
    } catch (err) {
      setGmailError(err?.message || 'Unable to start Google Sign-In.');
    }
  };

  const loadGmailInbox = async (silent = false, targetBizId = activeBusinessId) => {
    if (!targetBizId || isDemoUserAccount(getLoggedInUser())) {
      setGmailMessages([]);
      setActiveGmailMessage(null);
      activeGmailMessageIdRef.current = null;
      setGmailError(null);
      setGmailLoading(false);
      return;
    }
    if (!silent) setGmailLoading(true);
    setGmailError(null);
    try {
      const messages = await fetchGmailInboxApi(targetBizId);
      setGmailMessages(messages);
      if (messages.length > 0 && !activeGmailMessage) {
        handleSelectGmailMessage(messages[0]);
      }
    } catch (err) {
      setGmailError(
        err?.message || 'Failed to load Gmail messages. Please connect Google Account.'
      );
    } finally {
      if (!silent) setGmailLoading(false);
    }
  };

  const handleSelectGmailMessage = (msg) => {
    setActiveGmailMessage(msg);
    activeGmailMessageIdRef.current = msg?.id || null;
    setGmailDraftError(null);
    const cachedDraft = msg?.id ? gmailAiDraftsById[msg.id] : null;
    if (cachedDraft) {
      dispatch(setExternalAiSuggestion(cachedDraft));
    } else {
      dispatch(setExternalAiSuggestion({ draftText: '', meta: null }));
    }
  };

  const handleGenerateGmailReply = async () => {
    if (
      isDemoUserAccount(getLoggedInUser()) ||
      !activeGmailMessage ||
      !activeBusinessId ||
      generatingGmailAiDraft
    ) {
      return;
    }

    const targetMsg = activeGmailMessage;
    const targetBizId = activeBusinessId;
    setGeneratingGmailAiDraft(true);
    setGmailDraftError(null);

    try {
      const aiRes = await generateGmailReplyDraftApi(
        {
          messageText: targetMsg.bodyText || targetMsg.snippet,
          senderName: targetMsg.fromName,
          subject: targetMsg.subject,
        },
        targetBizId
      );

      const suggestionPayload = {
        draftText: aiRes.draftText || '',
        meta: {
          originalSuggestion: aiRes.draftText || '',
          category: aiRes.category || 'customer_inquiry',
          missingInformation:
            Array.isArray(aiRes.missingInfo) && aiRes.missingInfo.length > 0
              ? aiRes.missingInfo
              : aiRes.contextNote
                ? [aiRes.contextNote]
                : [],
          sourceMessageContent: targetMsg.bodyText || targetMsg.snippet,
          citations: Array.isArray(aiRes.citations) ? aiRes.citations : [],
        },
      };

      setGmailAiDraftsById((prev) => ({
        ...prev,
        [targetMsg.id]: suggestionPayload,
      }));

      if (activeGmailMessageIdRef.current === targetMsg.id) {
        dispatch(setExternalAiSuggestion(suggestionPayload));
        if (aiRes.draftText) {
          setReplyInput(aiRes.draftText);
          replyInputRef.current?.focus();
        }
      }
    } catch (err) {
      setGmailDraftError(
        err?.message || 'Failed to generate AI response for this message.'
      );
    } finally {
      setGeneratingGmailAiDraft(false);
    }
  };

  const handleSendGmailReply = async (replyText) => {
    const text = (replyText || '').trim();
    if (
      isDemoUserAccount(getLoggedInUser()) ||
      !text ||
      !activeGmailMessage ||
      gmailSending ||
      !activeBusinessId
    ) {
      return;
    }

    setGmailSending(true);
    setGmailError(null);
    try {
      const subject = activeGmailMessage.subject.toLowerCase().startsWith('re:')
        ? activeGmailMessage.subject
        : `Re: ${activeGmailMessage.subject}`;

      await sendGmailReplyApi(
        {
          threadId: activeGmailMessage.threadId,
          to: activeGmailMessage.fromEmail,
          subject,
          inReplyTo: activeGmailMessage.messageId,
          references: activeGmailMessage.references || activeGmailMessage.messageId,
          bodyText: text,
          businessId: activeBusinessId,
        },
        activeBusinessId
      );

      const sentReply = {
        id: `reply-${Date.now()}`,
        content: text,
        created_at: new Date().toISOString(),
        sender_type: 'agent',
      };

      setGmailRepliesByThread((prev) => ({
        ...prev,
        [activeGmailMessage.threadId]: [
          ...(prev[activeGmailMessage.threadId] || []),
          sentReply,
        ],
      }));

      setReplyInput('');
      setGmailSendToast(`Reply successfully sent to ${activeGmailMessage.fromEmail}`);
      setTimeout(() => setGmailSendToast(null), 5000);
    } catch (err) {
      setGmailError(err?.message || 'Failed to send Gmail reply.');
    } finally {
      setGmailSending(false);
    }
  };

  // Respect ?tab=inquiry|sheets query param or sidebar toggle/switch events
  useEffect(() => {
    const params = new URLSearchParams(location.search);
    const tabParam = params.get('tab');
    if (tabParam === 'inquiry') {
      setIsInquirySidebarOpen(true);
    } else if (tabParam === 'sheets') {
      setIsInquirySidebarOpen(false);
    }
  }, [location.search]);

  useEffect(() => {
    const handleSwitchTab = (e) => {
      if (e?.detail === 'inquiry') {
        setIsInquirySidebarOpen(true);
      } else if (e?.detail === 'sheets') {
        setIsInquirySidebarOpen(false);
      }
    };
    const handleToggleSidebar = () => {
      setIsInquirySidebarOpen((prev) => !prev);
    };
    const handleOpenSidebar = () => {
      setIsInquirySidebarOpen(true);
    };
    window.addEventListener('switchCompanyTab', handleSwitchTab);
    window.addEventListener('toggleCustomerInquirySidebar', handleToggleSidebar);
    window.addEventListener('openCustomerInquirySidebar', handleOpenSidebar);
    return () => {
      window.removeEventListener('switchCompanyTab', handleSwitchTab);
      window.removeEventListener('toggleCustomerInquirySidebar', handleToggleSidebar);
      window.removeEventListener('openCustomerInquirySidebar', handleOpenSidebar);
    };
  }, []);

  // Sync Google / Gmail authentication status for signed-in user
  useEffect(() => {
    let mounted = true;
    async function syncGoogleAuth() {
      if (!currentUser?.id || isDemoUserAccount(currentUser)) {
        if (mounted) {
          setGoogleAuthStatus({ connected: false, user: null, loading: false });
        }
        return;
      }
      try {
        const res = await getGoogleAuthStatusApi(currentUser.id);
        if (mounted) {
          setGoogleAuthStatus({
            connected: Boolean(res?.connected),
            user: res?.user || null,
            loading: false,
          });
        }
      } catch {
        if (mounted) {
          setGoogleAuthStatus({ connected: false, user: null, loading: false });
        }
      }
    }
    syncGoogleAuth();
    window.addEventListener('authChanged', syncGoogleAuth);
    return () => {
      mounted = false;
      window.removeEventListener('authChanged', syncGoogleAuth);
    };
  }, [currentUser?.id]);

  // Automatically load Gmail inbox when Gmail is connected and drawer opens
  useEffect(() => {
    if (
      isInquirySidebarOpen &&
      isGmailConnected &&
      activeBusinessId &&
      gmailMessages.length === 0 &&
      !gmailLoading
    ) {
      loadGmailInbox(false, activeBusinessId);
    }
  }, [isInquirySidebarOpen, isGmailConnected, activeBusinessId]);

  // Broadcast drawer open state & unread count to TopHeader & SheetManagementPanel
  const totalUnreadCount = isGmailConnected
    ? gmailMessages.length
    : conversations.reduce(
        (sum, conv) => sum + (Number(conv.unread_count) || 0),
        0
      );
  useEffect(() => {
    window.dispatchEvent(
      new CustomEvent('customerInquirySidebarState', {
        detail: {
          open: isInquirySidebarOpen,
          unreadCount: totalUnreadCount,
        },
      })
    );
  }, [isInquirySidebarOpen, totalUnreadCount]);

  // Close Customer Inquiry sidebar with Escape when no nested modal is open
  useEffect(() => {
    if (!isInquirySidebarOpen) return undefined;
    const handleKeyDown = (e) => {
      if (
        e.key === 'Escape' &&
        !showAnnouncementModal &&
        !showAnnouncementHistoryModal &&
        !showUploadContactsModal &&
        !activeInquiryCitation
      ) {
        setIsInquirySidebarOpen(false);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [
    isInquirySidebarOpen,
    showAnnouncementModal,
    showAnnouncementHistoryModal,
    showUploadContactsModal,
    activeInquiryCitation,
  ]);

  // Subscribe to workspace switching and auth changes
  useEffect(() => {
    const handleWorkspaceOrAuthSync = () => {
      setCurrentUser(getLoggedInUser());
      const nextBizId = getActiveBusinessId();
      setActiveWorkspaceName(getActiveWorkspaceName() || 'Workspace Customer Base');
      setActiveBusinessId((prev) => {
        if (prev !== nextBizId) {
          dispatch(resetCompanyWorkspaceState());
          setGmailMessages([]);
          setActiveGmailMessage(null);
          setMobileThreadOpen(false);
          activeGmailMessageIdRef.current = null;
          setGmailAiDraftsById({});
          setGmailDraftError(null);
          setGeneratingGmailAiDraft(false);
          setGmailError(null);
          setGmailRepliesByThread({});
          setGmailSendToast(null);
          setReplyInput('');
          setActiveInquiryCitation(null);
          setShowUploadContactsModal(false);
          setSelectedContactCsvFile(null);
          setContactUploadError(null);
          setContactUploadSuccess(null);
          loadWorkspaceContacts(nextBizId);
        }
        return nextBizId;
      });
    };

    window.addEventListener('workspaceChanged', handleWorkspaceOrAuthSync);
    window.addEventListener('authChanged', handleWorkspaceOrAuthSync);
    return () => {
      window.removeEventListener('workspaceChanged', handleWorkspaceOrAuthSync);
      window.removeEventListener('authChanged', handleWorkspaceOrAuthSync);
    };
  }, [dispatch]);

  // Initial load + periodic background polling for new customer inquiries scoped to signed-in user's activeBusinessId
  useEffect(() => {
    if (!currentUser?.id || !activeBusinessId) {
      return undefined;
    }

    dispatch(loadCompanyConversations({ silent: false, businessId: activeBusinessId }));
    dispatch(loadAnnouncementHistory(activeBusinessId));
    loadWorkspaceContacts(activeBusinessId);

    const interval = setInterval(() => {
      dispatch(loadCompanyConversations({ silent: true, businessId: activeBusinessId }));
    }, 4000);

    return () => {
      clearInterval(interval);
    };
  }, [dispatch, currentUser?.id, activeBusinessId]);

  // Scroll to bottom when Gmail chat thread updates inside drawer
  useEffect(() => {
    if (isInquirySidebarOpen && threadEndRef.current) {
      threadEndRef.current.scrollIntoView({ behavior: 'smooth' });
    }
  }, [
    activeGmailMessage?.id,
    gmailRepliesByThread,
    isInquirySidebarOpen,
  ]);

  // Send Gmail reply from bottom composer bar
  const handleBottomReplySubmit = async (e) => {
    e.preventDefault();
    const text = replyInput.trim();
    if (!text) return;
    await handleSendGmailReply(text);
  };

  // Open Announcement History modal and fetch fresh history from backend
  const handleOpenAnnouncementHistory = () => {
    setShowAnnouncementHistoryModal(true);
    dispatch(loadAnnouncementHistory());
  };

  // Generate AI Announcement Draft & Interpret Natural-Language Audience Criteria
  const handleDraftAnnouncement = async (e) => {
    if (e) e.preventDefault();
    const text = announcementPrompt.trim();
    if (!text || announcementDraftStatus === 'loading') return;

    dispatch(clearAnnouncementSendResult());
    await dispatch(createAnnouncementDraft(text));
  };

  // Confirm & Send Announcement Campaign ({ confirm: true })
  const handleConfirmSendAnnouncement = async () => {
    if (
      !announcementDraft ||
      !announcementDraft.id ||
      announcementDraft.status === 'clarification_needed' ||
      announcementDraft.clarification_needed ||
      announcementSendStatus === 'loading'
    ) {
      return;
    }

    await dispatch(
      confirmAndSendAnnouncement({
        announcementId: announcementDraft.id,
        subject: announcementDraft.subject,
        body: announcementDraft.body,
      })
    );
  };

  const isClarificationNeeded =
    announcementDraft?.status === 'clarification_needed' ||
    Boolean(announcementDraft?.clarification_needed);

  return (
    <div style={{ flex: 1, display: 'flex', flexDirection: 'column', width: '100%', minWidth: 0 }}>
      {/* Single NotebookLM-Style Workbench */}
      {!currentUser?.id ? (
        <div
          className="portal-card"
          style={{
            maxWidth: '560px',
            margin: '56px auto',
            padding: '34px 26px',
            textAlign: 'center',
            alignItems: 'center',
            gap: '14px',
            borderRadius: '14px',
          }}
        >
          <Inbox size={34} color="var(--primary-indigo)" />
          <h2 style={{ fontSize: '19px', fontWeight: 800, margin: 0 }}>
            Sign In to Access Your Workspaces
          </h2>
          <p style={{ fontSize: '13.5px', color: 'var(--text-secondary)', margin: 0, lineHeight: 1.55 }}>
            Your workspaces, spreadsheets, and customer inquiries are private to your account. Please sign in with your email and password or Google to continue.
          </p>
          <div style={{ display: 'flex', gap: '10px', flexWrap: 'wrap', justifyContent: 'center', marginTop: '6px' }}>
            <button
              type="button"
              className="btn-primary-indigo"
              style={{ padding: '9px 18px', fontSize: '13px' }}
              onClick={() => navigate('/')}
            >
              Go to Sign In Page
            </button>
            <button
              type="button"
              className="btn-warm-outlined"
              style={{ padding: '9px 18px', fontSize: '13px' }}
              onClick={async () => {
                try {
                  const url = await getGoogleAuthUrlApi('');
                  window.location.href = url;
                } catch (err) {
                  setGmailError(err?.message || 'Unable to start Google Sign-In.');
                }
              }}
            >
              Continue with Google
            </button>
          </div>
        </div>
      ) : !activeBusinessId ? (
        <div
          className="portal-card"
          style={{
            maxWidth: '560px',
            margin: '48px auto',
            padding: '32px 24px',
            textAlign: 'center',
            alignItems: 'center',
            gap: '12px',
          }}
        >
          <Inbox size={32} color="var(--primary-indigo)" />
          <h2 style={{ fontSize: '18px', fontWeight: 700, margin: 0 }}>
            No Workspace Selected Yet
          </h2>
          <p style={{ fontSize: '13.5px', color: 'var(--text-secondary)', margin: 0, lineHeight: 1.5 }}>
            Your account does not have an active workspace yet. Create a new workspace to manage spreadsheets, RAG policy documents, and customer inquiries.
          </p>
          <button
            type="button"
            className="btn-primary-indigo"
            style={{ marginTop: '6px', padding: '9px 18px', fontSize: '13px' }}
            onClick={() => window.dispatchEvent(new Event('openCreateWorkspaceModal'))}
          >
            Create New Workspace
          </button>
        </div>
      ) : (
        <>
          <div className="company-workbench-host">
            <SheetManagementPanel />
          </div>

          {/* Right-Side Slide-Over Customer Inquiry Sidebar (All Screen Sizes) */}
          <AnimatePresence>
            {isInquirySidebarOpen && (
              <>
                <motion.div
                  key="inquiry-drawer-backdrop"
                  className="inquiry-drawer-backdrop"
                  initial={{ opacity: 0 }}
                  animate={{ opacity: 1 }}
                  exit={{ opacity: 0 }}
                  transition={{ duration: 0.2 }}
                  onClick={() => setIsInquirySidebarOpen(false)}
                />
                <motion.aside
                  key="inquiry-drawer-panel"
                  className="inquiry-drawer-panel"
                  role="dialog"
                  aria-modal="true"
                  aria-label="Customer Inquiry Sidebar"
                  initial={{ x: '100%' }}
                  animate={{ x: 0 }}
                  exit={{ x: '100%' }}
                  transition={{ type: 'spring', stiffness: 360, damping: 36 }}
                  onClick={(e) => e.stopPropagation()}
                >
                  {/* Drawer Header */}
                  <div className="inquiry-drawer-header">
                    <div className="inquiry-drawer-title-group">
                      <div className="inquiry-drawer-icon-badge" aria-hidden="true">
                        <MessageSquare size={17} />
                      </div>
                      <div style={{ minWidth: 0 }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                          <h2 className="inquiry-drawer-title">Customer Inquiry</h2>
                          {activeWorkspaceName && (
                            <span className="inquiry-drawer-ws-pill">{activeWorkspaceName}</span>
                          )}
                          {isGmailConnected && (
                            <span className="inquiry-drawer-count-pill">
                              {gmailMessages.length} chat{gmailMessages.length === 1 ? '' : 's'}
                            </span>
                          )}
                        </div>
                        <p className="inquiry-drawer-subtitle">
                          {isGmailConnected
                            ? 'Gmail customer chat inbox'
                            : 'Connect Gmail to start messaging customers'}
                        </p>
                      </div>
                    </div>

                    <div className="inquiry-drawer-header-actions">
                      <button
                        type="button"
                        className="btn-warm-outlined inquiry-drawer-announcements-btn"
                        onClick={() => setShowAnnouncementModal(true)}
                        title="Open announcements & bulk send popup"
                      >
                        <Send size={13} />
                        <span>Announcements</span>
                        {Boolean(announcementDraft) && (
                          <span className="inquiry-drawer-draft-dot" aria-hidden="true" />
                        )}
                      </button>

                      <button
                        type="button"
                        className="btn-warm-outlined inquiry-drawer-contacts-btn"
                        onClick={handleOpenUploadContactsModal}
                        title="Upload workspace customer contacts CSV"
                      >
                        <Plus size={13} />
                        <span>Contacts</span>
                      </button>

                      <button
                        type="button"
                        className="icon-action-btn inquiry-drawer-close-btn"
                        onClick={() => setIsInquirySidebarOpen(false)}
                        aria-label="Close Customer Inquiry sidebar"
                        title="Close Customer Inquiry sidebar (Esc)"
                      >
                        <X size={18} />
                      </button>
                    </div>
                  </div>

                  {/* Drawer Body: Connect Gmail first, then Gmail Chat Box only */}
                  <div className="inquiry-drawer-body is-single-pane">
                    {!isGmailConnected ? (
                      <div className="inquiry-gmail-connect-wrap">
                        <div className="inquiry-gmail-connect-card liquid-glass-card">
                          <div className="inquiry-gmail-connect-icon" aria-hidden="true">
                            {googleAuthStatus.loading ? (
                              <Loader2 size={24} className="spin" />
                            ) : (
                              <Mail size={24} />
                            )}
                          </div>

                          <h3 className="inquiry-gmail-connect-title">
                            {googleAuthStatus.loading
                              ? 'Checking Gmail Connection...'
                              : 'Connect Your Gmail'}
                          </h3>

                          {!googleAuthStatus.loading && (
                            <>
                              <p className="inquiry-gmail-connect-desc">
                                {isDemoUser
                                  ? 'Gmail services are disabled in the shared Demo Account. Sign in with your Google account to open the customer chat box.'
                                  : 'Connect your Gmail account to read customer inquiries and reply directly inside the chat box.'}
                              </p>

                              {gmailError && (
                                <div className="alert-banner error" style={{ fontSize: '12px', textAlign: 'left', width: '100%' }}>
                                  <AlertCircle size={15} style={{ flexShrink: 0 }} />
                                  <span>{gmailError}</span>
                                </div>
                              )}

                              <button
                                type="button"
                                className="btn-primary-indigo inquiry-connect-gmail-btn"
                                onClick={handleConnectGmail}
                              >
                                <Mail size={16} />
                                <span>Connect Gmail</span>
                              </button>
                            </>
                          )}
                        </div>
                      </div>
                    ) : (
                      <section className="inquiry-main-card is-chat-only">
                        <div className={`inquiry-split-body ${mobileThreadOpen ? 'is-mobile-chat-open' : 'is-mobile-inbox-open'}`}>
                          {/* Left Sub-Column: Gmail Threads */}
                          <aside className="inbox-column">
                            <div className="inbox-header">
                              <span className="inbox-header-title" style={{ fontSize: '13px' }}>
                                Gmail Chat{' '}
                                {gmailMessages.length > 0 && (
                                  <span style={{ fontSize: '11.5px', color: 'var(--text-secondary)' }}>
                                    ({gmailMessages.length})
                                  </span>
                                )}
                              </span>

                              <div className="inbox-header-actions">
                                <button
                                  type="button"
                                  className="icon-action-btn"
                                  onClick={() => loadGmailInbox(false)}
                                  title="Refresh Gmail inbox"
                                >
                                  <RefreshCw
                                    size={15}
                                    className={gmailLoading ? 'spin' : ''}
                                  />
                                </button>
                              </div>
                            </div>

                            <div className="inbox-list">
                              {gmailLoading && gmailMessages.length === 0 ? (
                      <div
                        style={{
                          padding: '32px 16px',
                          textAlign: 'center',
                          color: 'var(--text-secondary)',
                          fontSize: '13px',
                          display: 'flex',
                          flexDirection: 'column',
                          alignItems: 'center',
                          gap: '8px',
                        }}
                      >
                        <Loader2 size={16} className="spin" />
                        <span>Loading Primary Gmail messages...</span>
                      </div>
                    ) : gmailError && gmailMessages.length === 0 ? (
                      <div style={{ padding: '16px' }}>
                        <div className="alert-banner error">
                          <AlertCircle size={15} style={{ flexShrink: 0 }} />
                          <div>
                            <div>{gmailError}</div>
                            <button
                              type="button"
                              className="btn-warm-outlined"
                              style={{ marginTop: 8, padding: '4px 10px', fontSize: 12 }}
                              onClick={() => loadGmailInbox(false)}
                            >
                              Retry
                            </button>
                          </div>
                        </div>
                      </div>
                    ) : gmailMessages.length === 0 ? (
                      <div
                        style={{
                          padding: '36px 18px',
                          textAlign: 'center',
                          color: 'var(--text-secondary)',
                        }}
                      >
                        <Mail
                          size={28}
                          style={{ margin: '0 auto 8px auto', opacity: 0.55 }}
                        />
                        <div
                          style={{
                            fontWeight: 600,
                            color: 'var(--text-primary)',
                            marginBottom: 4,
                          }}
                        >
                          No Gmail Messages
                        </div>
                        <p style={{ fontSize: '12px' }}>
                          No messages found in your Primary Gmail inbox.
                        </p>
                      </div>
                    ) : (
                      gmailMessages.map((msg) => {
                        const isSelected = activeGmailMessage?.id === msg.id;
                        return (
                          <div
                            key={msg.id}
                            className={`inbox-item ${isSelected ? 'active' : ''}`}
                            onClick={() => {
                              handleSelectGmailMessage(msg);
                              setMobileThreadOpen(true);
                            }}
                            style={{ cursor: 'pointer', display: 'flex', position: 'relative' }}
                          >
                            <div
                              className="avatar-circle"
                              style={{ backgroundColor: 'var(--status-error-bg)', color: 'var(--status-error)' }}
                            >
                              <Mail size={16} />
                            </div>

                            <div className="inbox-item-content">
                              <div className="inbox-item-top">
                                <span
                                  className="inbox-customer-name"
                                  style={{ maxWidth: '140px', overflow: 'hidden', textOverflow: 'ellipsis' }}
                                >
                                  {msg.fromName || msg.fromEmail}
                                </span>
                                <span className="inbox-time">
                                  {formatInboxTime(msg.date)}
                                </span>
                              </div>

                              <div
                                style={{
                                  fontSize: '12px',
                                  fontWeight: 600,
                                  color: 'var(--text-primary)',
                                  marginBottom: 2,
                                  overflow: 'hidden',
                                  textOverflow: 'ellipsis',
                                  whiteSpace: 'nowrap',
                                }}
                              >
                                {msg.subject || '(No subject)'}
                              </div>

                              <div className="inbox-item-bottom">
                                <span className="inbox-snippet">
                                  {msg.snippet}
                                </span>
                              </div>
                            </div>
                          </div>
                        );
                      })
                              )}
                            </div>
                          </aside>

                          {/* Right Sub-Column: Focused Gmail Chat Box */}
                          <div className="thread-column">
                            {!activeGmailMessage ? (
                    <div
                      style={{
                        margin: 'auto',
                        textAlign: 'center',
                        padding: '32px',
                        color: 'var(--text-secondary)',
                      }}
                    >
                      <Mail
                        size={32}
                        style={{ margin: '0 auto 10px auto', opacity: 0.5 }}
                      />
                      <div
                        style={{
                          fontSize: '15px',
                          fontWeight: 700,
                          color: 'var(--text-primary)',
                        }}
                      >
                        Select a Gmail Thread
                      </div>
                      <p style={{ fontSize: '13px', marginTop: 4 }}>
                        Choose an email from the left inbox to review customer inquiries and generate context-aware AI replies.
                      </p>
                    </div>
                  ) : (
                    <>
                      {/* Gmail Thread Header */}
                      <div className="thread-header" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                        <div className="thread-customer-info">
                          <button
                            type="button"
                            className="mobile-thread-back-btn"
                            onClick={() => setMobileThreadOpen(false)}
                            aria-label="Back to inbox"
                            title="Back to inbox"
                          >
                            <ArrowLeft size={17} />
                          </button>
                          <div
                            className="avatar-circle"
                            style={{ backgroundColor: 'var(--status-error-bg)', color: 'var(--status-error)' }}
                          >
                            <Mail size={18} />
                          </div>
                          <div>
                            <div
                              className="thread-customer-name"
                              style={{ display: 'flex', alignItems: 'center', gap: '8px' }}
                            >
                              <span>{activeGmailMessage.subject || '(No Subject)'}</span>
                              <span
                                style={{
                                  fontSize: '10px',
                                  fontWeight: 700,
                                  padding: '2px 6px',
                                  borderRadius: '4px',
                                  backgroundColor: 'var(--status-error-bg)',
                                  color: 'var(--status-error)',
                                }}
                              >
                                GMAIL PRIMARY
                              </span>
                            </div>
                            <div className="thread-customer-sub">
                              From: <strong>{activeGmailMessage.fromName}</strong> &lt;{activeGmailMessage.fromEmail}&gt; · {formatDateTime(activeGmailMessage.date)}
                            </div>
                          </div>
                        </div>
                      </div>

                      {/* Toast notification */}
                      {gmailSendToast && (
                        <div
                          style={{
                            padding: '8px 16px',
                            backgroundColor: 'var(--status-success-bg)',
                            borderBottom: '1px solid rgba(52, 211, 153, 0.35)',
                            color: 'var(--status-success)',
                            fontSize: '12px',
                            display: 'flex',
                            alignItems: 'center',
                            gap: '6px',
                          }}
                        >
                          <CheckCircle2 size={14} />
                          <span>{gmailSendToast}</span>
                        </div>
                      )}

                      {/* Gmail Thread Messages Scroll */}
                      <div className="thread-messages-scroll">
                        {/* Original Customer Email Bubble */}
                        <motion.div
                          initial={{ opacity: 0, y: 5 }}
                          animate={{ opacity: 1, y: 0 }}
                          className="msg-row customer"
                        >
                          <div
                            className="avatar-circle small"
                            style={{ backgroundColor: 'var(--status-error-bg)', color: 'var(--status-error)' }}
                          >
                            <Mail size={14} />
                          </div>
                          <div
                            className="msg-bubble"
                            style={{
                              maxWidth: '85%',
                              backgroundColor: 'var(--bg-card)',
                              border: '1px solid var(--border-warm)',
                              boxShadow: '0 1px 3px rgba(0, 0, 0, 0.05)',
                              color: 'var(--text-primary)',
                            }}
                          >
                            <div
                              style={{
                                fontWeight: 600,
                                fontSize: '12.5px',
                                marginBottom: 4,
                                color: 'var(--primary-indigo-text)',
                              }}
                            >
                              {activeGmailMessage.fromName} &lt;{activeGmailMessage.fromEmail}&gt;
                            </div>
                            <div
                              style={{
                                whiteSpace: 'pre-wrap',
                                lineHeight: 1.5,
                                fontSize: '13px',
                              }}
                            >
                              {activeGmailMessage.bodyText || activeGmailMessage.snippet}
                            </div>
                            <span className="msg-timestamp">
                              {formatDateTime(activeGmailMessage.date)}
                            </span>
                          </div>
                        </motion.div>

                        {/* Sent Replies in this session */}
                        {(gmailRepliesByThread[activeGmailMessage.threadId] || []).map((rep) => (
                          <motion.div
                            key={rep.id}
                            initial={{ opacity: 0, y: 5 }}
                            animate={{ opacity: 1, y: 0 }}
                            className="msg-row agent"
                          >
                            <div className="msg-bubble">
                              <div style={{ whiteSpace: 'pre-wrap', lineHeight: 1.5 }}>
                                {rep.content}
                              </div>
                              <span className="msg-timestamp">
                                {formatInboxTime(rep.created_at)} · Sent via Gmail
                              </span>
                            </div>
                          </motion.div>
                        ))}

                        <div ref={threadEndRef} />
                      </div>

                      {/* Reply & AI Draft Error Notices */}
                      {(gmailError || gmailDraftError) && (
                        <div
                          style={{
                            padding: '0 16px 8px 16px',
                            backgroundColor: 'var(--bg-panel)',
                          }}
                        >
                          <div className="alert-banner error">
                            <AlertCircle size={15} style={{ flexShrink: 0 }} />
                            <span>{gmailError || gmailDraftError}</span>
                          </div>
                        </div>
                      )}

                      {/* Verified Knowledge Citations from AI Draft (when generated) */}
                      {Array.isArray(gmailAiDraftsById[activeGmailMessage.id]?.meta?.citations) &&
                        gmailAiDraftsById[activeGmailMessage.id].meta.citations.length > 0 && (
                          <div className="inquiry-chat-citations-bar">
                            <span className="inquiry-chat-citations-label">Sources:</span>
                            <CitationBadges
                              citations={gmailAiDraftsById[activeGmailMessage.id].meta.citations}
                              maxDisplay={5}
                              onSelectCitation={(c) => setActiveInquiryCitation(c)}
                            />
                          </div>
                        )}

                      {/* Bottom Gmail Chat Composer */}
                      <form className="thread-composer-bar" onSubmit={handleBottomReplySubmit}>
                        <div className="composer-input-wrap">
                          <Mail size={17} color="var(--text-muted)" />
                          <input
                            ref={replyInputRef}
                            type="text"
                            className="composer-input"
                            placeholder={`Reply to ${activeGmailMessage.fromName || activeGmailMessage.fromEmail}...`}
                            value={replyInput}
                            onChange={(e) => setReplyInput(e.target.value)}
                            disabled={gmailSending}
                          />
                        </div>

                        <button
                          type="button"
                          className="btn-warm-outlined inquiry-chat-ai-btn"
                          onClick={handleGenerateGmailReply}
                          disabled={generatingGmailAiDraft || gmailSending || !activeBusinessId}
                          title="Generate workspace-grounded AI draft reply"
                        >
                          {generatingGmailAiDraft ? (
                            <Loader2 size={14} className="spin" />
                          ) : (
                            <Sparkles size={14} />
                          )}
                          <span>{generatingGmailAiDraft ? 'Drafting...' : 'AI Draft'}</span>
                        </button>

                        <button
                          type="submit"
                          className="composer-send-btn"
                          disabled={!replyInput.trim() || gmailSending}
                          title="Send email reply via Gmail"
                        >
                          {gmailSending ? (
                            <Loader2 size={16} className="spin" />
                          ) : (
                            <Send size={17} />
                          )}
                        </button>
                      </form>
                    </>
                  )}
                </div>
              </div>
            </section>
          )}
        </div>
      </motion.aside>
    </>
  )}
</AnimatePresence>
</>
)}

      {/* Announcements & Bulk Send Pop-up Modal */}
      <AnimatePresence>
        {showAnnouncementModal && (
          <motion.div
            className="modal-backdrop"
            style={{ zIndex: 1120 }}
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.2, ease: 'easeOut' }}
            onClick={() => setShowAnnouncementModal(false)}
          >
            <motion.div
              className="modal-card liquid-glass-modal announcement-popup-modal"
              style={{
                maxWidth: '640px',
                width: '94vw',
                maxHeight: '88vh',
                overflow: 'hidden',
                display: 'flex',
                flexDirection: 'column',
                gap: '14px',
              }}
              initial={{ opacity: 0, scale: 0.96, y: 12 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.96, y: 8 }}
              transition={{ duration: 0.22, ease: [0.16, 1, 0.3, 1] }}
              onClick={(e) => e.stopPropagation()}
            >
              <div className="announcement-title-row">
                <div className="announcement-heading" style={{ fontSize: '15.5px' }}>
                  <Send size={16} color="var(--primary-indigo)" />
                  <span>Announcements &amp; Bulk Send</span>
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                  <button
                    type="button"
                    className="bulk-history-trigger-btn"
                    onClick={handleOpenAnnouncementHistory}
                    title="View Bulk Send History"
                  >
                    <History size={13} />
                    <span>History</span>
                    {announcementHistory.length > 0 && (
                      <span className="bulk-history-count-pill">
                        {announcementHistory.length}
                      </span>
                    )}
                  </button>
                  <button
                    type="button"
                    className="icon-action-btn"
                    onClick={() => setShowAnnouncementModal(false)}
                    aria-label="Close announcements modal"
                  >
                    <X size={18} />
                  </button>
                </div>
              </div>

              <div className="announcement-popup-body">
                <div className="form-group">
                  <label
                    className="copilot-field-label"
                    htmlFor="bulk-announcement-prompt"
                  >
                    Choose Audience
                  </label>

                  {/* Audience Quick-Targeting Chips */}
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px', marginBottom: '8px' }}>
                    <button
                      type="button"
                      className="btn-warm-outlined"
                      style={{
                        fontSize: '11px',
                        padding: '4px 10px',
                        borderRadius: '999px',
                        fontWeight: 600,
                        backgroundColor: announcementPrompt.toLowerCase().includes('workspace customer base')
                          ? 'var(--accent-lavender-bg)'
                          : 'transparent',
                        borderColor: announcementPrompt.toLowerCase().includes('workspace customer base')
                          ? 'var(--primary-indigo)'
                          : 'var(--border-warm)',
                      }}
                      onClick={() => {
                        setAnnouncementPrompt(
                          `Bulk send an exclusive update to our ${activeWorkspaceName} workspace customer base.`
                        );
                        dispatch(clearAnnouncementDraft());
                        dispatch(clearAnnouncementSendResult());
                      }}
                    >
                      <Users size={11} style={{ marginRight: 4 }} />
                      {activeWorkspaceName} Base ({workspaceContacts.workspace_csv_count || 0})
                    </button>

                    <button
                      type="button"
                      className="btn-warm-outlined"
                      style={{
                        fontSize: '11px',
                        padding: '4px 10px',
                        borderRadius: '999px',
                        fontWeight: 600,
                        backgroundColor: announcementPrompt.toLowerCase().includes('filtered contacts')
                          ? 'var(--accent-lavender-bg)'
                          : 'transparent',
                        borderColor: announcementPrompt.toLowerCase().includes('filtered contacts')
                          ? 'var(--primary-indigo)'
                          : 'var(--border-warm)',
                      }}
                      onClick={() => {
                        setAnnouncementPrompt(
                          'Bulk send a personalized update to our filtered contacts.'
                        );
                        dispatch(clearAnnouncementDraft());
                        dispatch(clearAnnouncementSendResult());
                      }}
                    >
                      <Filter size={11} style={{ marginRight: 4 }} />
                      Filtered Contacts ({workspaceContacts.filtered_count || 0})
                    </button>

                    <button
                      type="button"
                      className="btn-warm-outlined"
                      style={{
                        fontSize: '11px',
                        padding: '4px 10px',
                        borderRadius: '999px',
                        fontWeight: 600,
                      }}
                      onClick={() => {
                        setAnnouncementPrompt(
                          'Bulk send an announcement to all users who registered after 2026-01-01.'
                        );
                        dispatch(clearAnnouncementDraft());
                        dispatch(clearAnnouncementSendResult());
                      }}
                    >
                      All Registered Users
                    </button>
                  </div>

                  <textarea
                    id="bulk-announcement-prompt"
                    className="announcement-prompt-textarea"
                    value={announcementPrompt}
                    onChange={(e) => {
                      setAnnouncementPrompt(e.target.value);
                    }}
                    disabled={
                      announcementDraftStatus === 'loading' ||
                      announcementSendStatus === 'loading'
                    }
                    placeholder='e.g. "Bulk send a 20% discount offer to our workspace customer base."'
                  />
                </div>

                <button
                  type="button"
                  className="btn-warm-outlined"
                  style={{
                    width: '100%',
                    justifyContent: 'center',
                    padding: '9px 12px',
                    fontWeight: 700,
                    borderColor: 'var(--primary-indigo)',
                    color: 'var(--primary-indigo-text)',
                  }}
                  disabled={
                    !announcementPrompt.trim() ||
                    announcementDraftStatus === 'loading' ||
                    announcementSendStatus === 'loading'
                  }
                  onClick={handleDraftAnnouncement}
                >
                  {announcementDraftStatus === 'loading' ? (
                    <>
                      <Loader2 size={14} className="spin" />
                      Interpreting Audience &amp; Drafting...
                    </>
                  ) : (
                    <>
                      <Sparkles size={14} />
                      Draft &amp; Preview Bulk Send
                    </>
                  )}
                </button>

                {announcementDraftError && (
                  <div className="alert-banner error" style={{ fontSize: '12px' }}>
                    <AlertCircle size={15} style={{ flexShrink: 0, marginTop: 1 }} />
                    <span>{announcementDraftError}</span>
                  </div>
                )}

                {/* Ambiguous / Invalid Audience Clarification Alert */}
                {announcementDraft && isClarificationNeeded && (
                  <div
                    className="alert-banner warning"
                    style={{
                      fontSize: '12px',
                      flexDirection: 'column',
                      alignItems: 'flex-start',
                      gap: '6px',
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: '6px', fontWeight: 700 }}>
                      <AlertTriangle size={15} />
                      <span>Audience Clarification Required (Send Blocked)</span>
                    </div>
                    <div>{announcementDraft.message}</div>
                    <div style={{ fontSize: '11px', opacity: 0.9 }}>
                      Interpreted Criteria:{' '}
                      <strong>{announcementDraft.audience_description}</strong> ·
                      Matching Recipients: <strong>0</strong>
                    </div>
                  </div>
                )}

                {/* Valid Draft & Interpreted Audience Preview */}
                {announcementDraft && !isClarificationNeeded && (
                  <div
                    className="ai-suggestion-box liquid-glass-card"
                    style={{
                      padding: '12px',
                      gap: '8px',
                      borderColor: 'var(--accent-lavender-border)',
                    }}
                  >
                    <div
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        flexWrap: 'wrap',
                        gap: '6px',
                        paddingBottom: '6px',
                        borderBottom: '1px solid var(--border-warm)',
                      }}
                    >
                      <div
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          gap: '6px',
                          fontSize: '12px',
                          fontWeight: 700,
                          color: 'var(--primary-indigo-text)',
                        }}
                      >
                        <Users size={14} />
                        <span>
                          Target: {announcementDraft.audience_description}
                        </span>
                      </div>
                      <span
                        style={{
                          padding: '2px 8px',
                          borderRadius: '999px',
                          fontSize: '11px',
                          fontWeight: 700,
                          backgroundColor:
                            announcementDraft.recipient_count > 0
                              ? 'var(--status-success-bg)'
                              : 'var(--status-error-bg)',
                          color:
                            announcementDraft.recipient_count > 0
                              ? 'var(--status-success)'
                              : 'var(--status-error)',
                        }}
                      >
                        {announcementDraft.recipient_count} Recipient
                        {announcementDraft.recipient_count === 1 ? '' : 's'}
                      </span>
                    </div>

                    {Array.isArray(announcementDraft.matching_recipients_preview) &&
                      announcementDraft.matching_recipients_preview.length > 0 && (
                        <div style={{ fontSize: '11px', color: 'var(--text-secondary)' }}>
                          <strong>Matched:</strong>{' '}
                          {announcementDraft.matching_recipients_preview
                            .map((r) => `${r.customer_name} (${r.email})`)
                            .join(', ')}
                        </div>
                      )}

                    {Array.isArray(announcementDraft?.citations) &&
                      announcementDraft.citations.length > 0 && (
                        <div style={{ marginTop: '2px', marginBottom: '2px' }}>
                          <div
                            style={{
                              fontSize: '11px',
                              fontWeight: 600,
                              color: 'var(--text-secondary)',
                              marginBottom: '4px',
                            }}
                          >
                            Verified Knowledge Sources:
                          </div>
                          <CitationBadges
                            citations={announcementDraft.citations}
                            onSelectCitation={(c) => setActiveInquiryCitation(c)}
                          />
                        </div>
                      )}

                    <div className="form-group">
                      <label
                        className="form-label"
                        htmlFor="announcement-draft-subject"
                        style={{ fontSize: '11.5px' }}
                      >
                        Subject Line:
                      </label>
                      <input
                        id="announcement-draft-subject"
                        type="text"
                        className="form-input"
                        style={{ padding: '6px 10px', fontSize: '12.5px' }}
                        value={announcementDraft.subject || ''}
                        onChange={(e) =>
                          dispatch(
                            updateAnnouncementDraftFields({
                              subject: e.target.value,
                            })
                          )
                        }
                        disabled={announcementSendStatus === 'loading'}
                      />
                    </div>

                    <div className="form-group">
                      <label
                        className="form-label"
                        htmlFor="announcement-draft-body"
                        style={{ fontSize: '11.5px' }}
                      >
                        Email Body (personalized with {'{{customer_name}}'}):
                      </label>
                      <textarea
                        id="announcement-draft-body"
                        className="ai-draft-textarea"
                        style={{ minHeight: '92px', fontSize: '12px' }}
                        value={announcementDraft.body || ''}
                        onChange={(e) =>
                          dispatch(
                            updateAnnouncementDraftFields({
                              body: e.target.value,
                            })
                          )
                        }
                        disabled={announcementSendStatus === 'loading'}
                      />
                    </div>

                    {announcementSendError && (
                      <div className="alert-banner error" style={{ fontSize: '12px' }}>
                        <AlertCircle size={14} style={{ flexShrink: 0 }} />
                        <span>{announcementSendError}</span>
                      </div>
                    )}

                    <button
                      type="button"
                      className="btn-primary-indigo"
                      style={{ width: '100%', padding: '9px 14px' }}
                      disabled={
                        announcementSendStatus === 'loading' ||
                        announcementDraft.recipient_count === 0 ||
                        !announcementDraft.subject?.trim() ||
                        !announcementDraft.body?.trim()
                      }
                      onClick={handleConfirmSendAnnouncement}
                    >
                      {announcementSendStatus === 'loading' ? (
                        <>
                          <Loader2 size={15} className="spin" />
                          Executing Bulk Send to {announcementDraft.recipient_count} Recipient(s)...
                        </>
                      ) : (
                        <>
                          <Rocket size={15} />
                          Confirm &amp; Execute Bulk Send to {announcementDraft.recipient_count}{' '}
                          Recipient{announcementDraft.recipient_count === 1 ? '' : 's'}
                        </>
                      )}
                    </button>
                  </div>
                )}

                {/* Post-Send Delivery Summary */}
                {announcementSendResult && (
                  <div
                    className={`alert-banner ${
                      announcementSendResult.failed_count > 0 ? 'warning' : 'success'
                    }`}
                    style={{
                      flexDirection: 'column',
                      alignItems: 'flex-start',
                      gap: '6px',
                      fontSize: '12px',
                    }}
                  >
                    <div
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        width: '100%',
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', gap: '6px', fontWeight: 700 }}>
                        <CheckCircle2 size={15} />
                        <span>
                          Bulk Send Execution Summary ({announcementSendResult.status})
                        </span>
                      </div>
                      <span style={{ fontSize: '11px', opacity: 0.9 }}>
                        {formatDateTime(announcementSendResult.sent_at)}
                      </span>
                    </div>

                    <div style={{ display: 'flex', gap: '12px', fontSize: '11.5px', marginTop: 2 }}>
                      <span>
                        Total Targeted: <strong>{announcementSendResult.total_recipients}</strong>
                      </span>
                      <span style={{ color: 'var(--status-success)' }}>
                        Sent: <strong>{announcementSendResult.sent_count}</strong>
                      </span>
                      {announcementSendResult.failed_count > 0 && (
                        <span style={{ color: 'var(--status-error)' }}>
                          Failed: <strong>{announcementSendResult.failed_count}</strong>
                        </span>
                      )}
                    </div>
                  </div>
                )}
              </div>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Announcement History Modal (Live Backend Integration) */}
      <AnimatePresence>
        {showAnnouncementHistoryModal && (
          <motion.div
            className="modal-backdrop"
            style={{ zIndex: 1150 }}
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.2, ease: "easeOut" }}
            onClick={() => setShowAnnouncementHistoryModal(false)}
          >
            <motion.div
              className="modal-card liquid-glass-modal"
              style={{
                maxWidth: '680px',
                maxHeight: '85vh',
                overflow: 'hidden',
                display: 'flex',
                flexDirection: 'column',
              }}
              initial={{ opacity: 0, y: 12 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: 8 }}
              transition={{ duration: 0.22, ease: [0.16, 1, 0.3, 1] }}
              onClick={(e) => e.stopPropagation()}
            >
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                  <Send size={18} color="var(--primary-indigo)" />
                  <h3 style={{ fontSize: '16px', fontWeight: 700 }}>
                    Bulk Send History
                  </h3>
                  <span
                    style={{
                      fontSize: '11.5px',
                      fontWeight: 600,
                      color: 'var(--text-secondary)',
                    }}
                  >
                    ({announcementHistory.length} total)
                  </span>
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                  <button
                    type="button"
                    className="icon-action-btn"
                    onClick={() => dispatch(loadAnnouncementHistory())}
                    title="Refresh bulk send history"
                  >
                    <RefreshCw
                      size={15}
                      className={
                        announcementHistoryStatus === 'loading' ? 'spin' : ''
                      }
                    />
                  </button>
                  <button
                    type="button"
                    className="icon-action-btn"
                    onClick={() => setShowAnnouncementHistoryModal(false)}
                  >
                    <X size={18} />
                  </button>
                </div>
              </div>

              {announcementHistoryError && (
                <div className="alert-banner error">
                  <AlertCircle size={16} style={{ flexShrink: 0 }} />
                  <span>{announcementHistoryError}</span>
                </div>
              )}

              <div
                style={{
                  flex: 1,
                  overflowY: 'auto',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: '10px',
                  paddingRight: '4px',
                }}
              >
                {announcementHistoryStatus === 'loading' &&
                announcementHistory.length === 0 ? (
                  <div
                    style={{
                      padding: '32px',
                      textAlign: 'center',
                      color: 'var(--text-secondary)',
                      fontSize: '13px',
                    }}
                  >
                    Loading bulk send history...
                  </div>
                ) : announcementHistory.length === 0 ? (
                  <div
                    style={{
                      padding: '32px',
                      textAlign: 'center',
                      color: 'var(--text-secondary)',
                      fontSize: '13px',
                      backgroundColor: 'var(--bg-subtle-warm)',
                      borderRadius: '8px',
                      border: '1px solid var(--border-warm)',
                    }}
                  >
                    No bulk send campaigns have been drafted or sent for this workspace yet.
                  </div>
                ) : (
                  announcementHistory.map((ann) => {
                    const isSent =
                      ann.status === 'sent' || ann.status === 'partially_sent';
                    return (
                      <div
                        key={ann.id}
                        className="liquid-glass-card"
                        style={{
                          padding: '12px 14px',
                          display: 'flex',
                          flexDirection: 'column',
                          gap: '6px',
                        }}
                      >
                        <div
                          style={{
                            display: 'flex',
                            justifyContent: 'space-between',
                            alignItems: 'flex-start',
                            gap: '10px',
                            flexWrap: 'wrap',
                          }}
                        >
                          <div>
                            <div
                              style={{
                                fontWeight: 700,
                                fontSize: '13.5px',
                                color: 'var(--text-primary)',
                              }}
                            >
                              {ann.subject || 'Untitled Bulk Send'}
                            </div>
                            <div
                              style={{
                                fontSize: '11.5px',
                                color: 'var(--text-secondary)',
                                display: 'flex',
                                alignItems: 'center',
                                gap: '8px',
                                marginTop: '2px',
                              }}
                            >
                              <span
                                style={{
                                  display: 'inline-flex',
                                  alignItems: 'center',
                                  gap: '4px',
                                }}
                              >
                                <Calendar size={11} />
                                {formatDateTime(ann.sent_at || ann.created_at)}
                              </span>
                              <span>·</span>
                              <span>
                                Audience:{' '}
                                <strong>
                                  {ann.audience_description ||
                                    'All registered customers'}
                                </strong>
                              </span>
                            </div>
                          </div>

                          <div
                            style={{
                              display: 'flex',
                              alignItems: 'center',
                              gap: '6px',
                            }}
                          >
                            {/* Recipient Count Badge beside each entry */}
                            <span
                              style={{
                                padding: '3px 9px',
                                borderRadius: '999px',
                                fontSize: '11.5px',
                                fontWeight: 700,
                                backgroundColor: isSent
                                  ? 'var(--status-success-bg)'
                                  : 'var(--accent-lavender-bg)',
                                color: isSent
                                  ? 'var(--status-success)'
                                  : 'var(--primary-indigo-dark)',
                                border: '1px solid rgba(99,102,241,0.2)',
                              }}
                            >
                              {ann.status === 'draft'
                                ? `${ann.recipient_count ?? ann.total_recipients ?? 0} Target Recipients`
                                : `${ann.sent_count ?? 0} Sent${
                                    ann.failed_count > 0
                                      ? ` (${ann.failed_count} Failed)`
                                      : ''
                                  }`}
                            </span>

                            <span
                              style={{
                                padding: '2px 7px',
                                borderRadius: '999px',
                                fontSize: '10.5px',
                                fontWeight: 700,
                                textTransform: 'uppercase',
                                backgroundColor:
                                  ann.status === 'sent'
                                    ? 'var(--status-success-bg)'
                                    : ann.status === 'partially_sent'
                                      ? 'var(--status-warning-bg)'
                                      : ann.status === 'failed'
                                        ? 'var(--status-error-bg)'
                                        : 'var(--accent-lavender-bg)',
                                color:
                                  ann.status === 'sent'
                                    ? 'var(--status-success)'
                                    : ann.status === 'partially_sent'
                                      ? 'var(--status-warning)'
                                      : ann.status === 'failed'
                                        ? 'var(--status-error)'
                                        : 'var(--primary-indigo-text)',
                              }}
                            >
                              {ann.status}
                            </span>
                          </div>
                        </div>

                        <div
                          style={{
                            fontSize: '12px',
                            color: 'var(--text-primary)',
                            whiteSpace: 'pre-wrap',
                            backgroundColor: 'var(--bg-card)',
                            padding: '8px 10px',
                            borderRadius: '6px',
                            border: '1px solid var(--border-warm)',
                          }}
                        >
                          {ann.body || ann.content}
                        </div>

                        {Array.isArray(ann.failed_recipients) &&
                          ann.failed_recipients.length > 0 && (
                            <div
                              style={{
                                fontSize: '11.5px',
                                color: 'var(--status-error)',
                                backgroundColor: 'var(--status-error-bg)',
                                padding: '6px 8px',
                                borderRadius: '6px',
                                border: '1px solid rgba(248, 113, 113, 0.38)',
                              }}
                            >
                              <strong>Failed Deliveries:</strong>{' '}
                              {ann.failed_recipients
                                .map(
                                  (fr) =>
                                    `${fr.customer_name} (${fr.email}: ${fr.reason || fr.error_message})`
                                )
                                .join('; ')}
                            </div>
                          )}
                      </div>
                    );
                  })
                )}
              </div>

              <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                <button
                  type="button"
                  className="btn-warm-outlined"
                  onClick={() => setShowAnnouncementHistoryModal(false)}
                >
                  Close
                </button>
              </div>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Upload Workspace Contacts CSV Modal */}
      <AnimatePresence>
        {showUploadContactsModal && (
          <motion.div
            className="modal-backdrop"
            style={{ zIndex: 1150 }}
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.2, ease: 'easeOut' }}
            onClick={() => !isUploadingContactCsv && setShowUploadContactsModal(false)}
          >
            <motion.div
              className="modal-card liquid-glass-modal"
              style={{
                maxWidth: '490px',
                gap: '14px',
                borderRadius: '16px',
              }}
              initial={{ opacity: 0, y: 12 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: 8 }}
              transition={{ duration: 0.22, ease: [0.16, 1, 0.3, 1] }}
              onClick={(e) => e.stopPropagation()}
            >
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                  <div
                    style={{
                      width: 34,
                      height: 34,
                      borderRadius: '10px',
                      backgroundColor: 'var(--accent-lavender-bg)',
                      color: 'var(--primary-indigo)',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      flexShrink: 0,
                    }}
                  >
                    <Users size={18} />
                  </div>
                  <div>
                    <h3 style={{ fontSize: '16px', fontWeight: 700, margin: 0 }}>
                      Upload Workspace Contacts CSV
                    </h3>
                    <p style={{ fontSize: '12px', color: 'var(--text-secondary)', margin: 0 }}>
                      {activeWorkspaceName} · {workspaceContacts.workspace_csv_count || 0} contact(s) saved
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  className="icon-action-btn"
                  onClick={() => setShowUploadContactsModal(false)}
                  disabled={isUploadingContactCsv}
                  aria-label="Close upload contacts modal"
                >
                  <X size={18} />
                </button>
              </div>

              <div className="alert-banner info" style={{ fontSize: '12px' }}>
                <Info size={15} style={{ flexShrink: 0, marginTop: 1 }} />
                <div>
                  Your CSV file must include <strong>name</strong> and{' '}
                  <strong>email id</strong> (or <strong>email</strong>) columns. Duplicate
                  email addresses are automatically merged for{' '}
                  <strong>{activeWorkspaceName}</strong>.
                </div>
              </div>

              {contactUploadError && (
                <div className="alert-banner error" style={{ fontSize: '12px' }}>
                  <AlertCircle size={15} style={{ flexShrink: 0, marginTop: 1 }} />
                  <span>{contactUploadError}</span>
                </div>
              )}

              {contactUploadSuccess && (
                <div className="alert-banner success" style={{ fontSize: '12px' }}>
                  <CheckCircle2 size={15} style={{ flexShrink: 0, marginTop: 1 }} />
                  <span>{contactUploadSuccess}</span>
                </div>
              )}

              <label
                className={`csv-upload-dropzone ${selectedContactCsvFile ? 'has-file' : ''}`}
              >
                <Upload size={22} color="var(--primary-indigo)" />
                {selectedContactCsvFile ? (
                  <>
                    <div
                      style={{
                        fontSize: '13px',
                        fontWeight: 700,
                        color: 'var(--text-primary)',
                        wordBreak: 'break-word',
                      }}
                    >
                      {selectedContactCsvFile.name}
                    </div>
                    <div style={{ fontSize: '11.5px', color: 'var(--text-secondary)' }}>
                      {(selectedContactCsvFile.size / 1024).toFixed(1)} KB · Click to choose a different CSV
                    </div>
                  </>
                ) : (
                  <>
                    <div
                      style={{
                        fontSize: '13px',
                        fontWeight: 600,
                        color: 'var(--text-primary)',
                      }}
                    >
                      Click to select a CSV file
                    </div>
                    <div style={{ fontSize: '11.5px', color: 'var(--text-secondary)' }}>
                      Accepted format: <code>.csv</code> with <strong>name</strong> and{' '}
                      <strong>email id</strong> columns
                    </div>
                  </>
                )}
                <input
                  type="file"
                  accept=".csv"
                  style={{ display: 'none' }}
                  disabled={isUploadingContactCsv}
                  onChange={(e) => {
                    const file = e.target.files?.[0] || null;
                    setSelectedContactCsvFile(file);
                    setContactUploadError(null);
                    setContactUploadSuccess(null);
                    e.target.value = '';
                  }}
                />
              </label>

              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '10px' }}>
                <button
                  type="button"
                  className="btn-warm-outlined"
                  onClick={() => setShowUploadContactsModal(false)}
                  disabled={isUploadingContactCsv}
                  style={{ fontSize: '12.5px', padding: '6px 14px' }}
                >
                  Close
                </button>
                <button
                  type="button"
                  className="btn-primary-indigo"
                  disabled={!selectedContactCsvFile || isUploadingContactCsv}
                  onClick={() => handleCsvContactUpload(selectedContactCsvFile)}
                  style={{ fontSize: '12.5px', padding: '6px 16px' }}
                >
                  {isUploadingContactCsv ? (
                    <>
                      <Loader2 size={14} className="spin" />
                      Uploading...
                    </>
                  ) : (
                    <>
                      <Upload size={14} />
                      Upload Contacts CSV
                    </>
                  )}
                </button>
              </div>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Citation Inspector Modal */}
      <CitationInspectorModal
        citation={activeInquiryCitation}
        workspaceId={activeBusinessId}
        onClose={() => setActiveInquiryCitation(null)}
      />
    </div>
  );
}
