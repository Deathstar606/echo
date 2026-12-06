import React, { useEffect, useState, useRef } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { AnimatePresence, motion } from 'framer-motion';
import {
  MessageSquare,
  Building2,
  X,
  Copy,
  Check,
  AlertCircle,
  Loader2,
  LogOut,
  Plus,
  ChevronDown,
  Link2,
  Pencil,
  Share2,
  Users,
  Trash2,
} from 'lucide-react';
import {
  getGoogleAuthStatusApi,
  getGoogleAuthUrlApi,
  getUserWorkspacesApi,
  createWorkspaceApi,
  renameWorkspaceApi,
  getWorkspaceSharesApi,
  shareWorkspaceApi,
  revokeWorkspaceShareApi,
} from '../services/api';
import {
  getActiveWorkspaceId,
  getActiveWorkspaceName,
  setActiveWorkspace,
  clearActiveWorkspace,
  getLoggedInUser,
  setLoggedInUser,
  isDemoUserAccount,
} from '../config/constants';
import {
  clearAllL1Cache,
  clearUserWorkspaceCache,
} from '../services/workspaceContextCache';
import { prefetchWorkspaceContext } from '../services/workspacePrefetch';
import logoImg from '../assets/logo.png';

export default function TopHeader() {
  const location = useLocation();
  const navigate = useNavigate();
  const hoverPrefetchTimerRef = useRef(null);
  const [isInquiryDrawerOpen, setIsInquiryDrawerOpen] = useState(false);
  const [inquiryUnreadCount, setInquiryUnreadCount] = useState(0);

  const [currentUser, setCurrentUser] = useState(() => getLoggedInUser());
  const [currentWsId, setCurrentWsId] = useState(() => getActiveWorkspaceId());
  const [currentWsName, setCurrentWsName] = useState(() => getActiveWorkspaceName());

  const [userWorkspaces, setUserWorkspaces] = useState([]);
  const [showWsDropdown, setShowWsDropdown] = useState(false);
  const [showCreateWsModal, setShowCreateWsModal] = useState(false);
  const [newWsName, setNewWsName] = useState('');
  const [isCreatingWs, setIsCreatingWs] = useState(false);
  const [createWsError, setCreateWsError] = useState(null);

  const [showRenameWsModal, setShowRenameWsModal] = useState(false);
  const [renameWsTarget, setRenameWsTarget] = useState(null);
  const [renameWsInput, setRenameWsInput] = useState('');
  const [isRenamingWs, setIsRenamingWs] = useState(false);
  const [renameWsError, setRenameWsError] = useState(null);

  const [showShareWsModal, setShowShareWsModal] = useState(false);
  const [shareWsTarget, setShareWsTarget] = useState(null);
  const [shareIdentifier, setShareIdentifier] = useState('');
  const [shareRole, setShareRole] = useState('editor');
  const [shareMembers, setShareMembers] = useState({ owner: null, shares: [] });
  const [isLoadingShares, setIsLoadingShares] = useState(false);
  const [isSubmittingShare, setIsSubmittingShare] = useState(false);
  const [revokingUserId, setRevokingUserId] = useState(null);
  const [shareWsError, setShareWsError] = useState(null);
  const [shareWsSuccess, setShareWsSuccess] = useState(null);

  const [googleAuth, setGoogleAuth] = useState({ connected: false, user: null, loading: true });
  const [googleAuthErrorBanner, setGoogleAuthErrorBanner] = useState(null);
  const [googleLinkedNotice, setGoogleLinkedNotice] = useState(null);
  const [showUserDropdown, setShowUserDropdown] = useState(false);
  const [copiedId, setCopiedId] = useState(false);

  const wsDropdownRef = useRef(null);
  const userDropdownRef = useRef(null);

  // Close workspace or user dropdown when clicking outside anywhere on the webpage or pressing Escape
  useEffect(() => {
    function handleClickOutside(event) {
      if (
        showWsDropdown &&
        wsDropdownRef.current &&
        !wsDropdownRef.current.contains(event.target)
      ) {
        setShowWsDropdown(false);
      }
      if (
        showUserDropdown &&
        userDropdownRef.current &&
        !userDropdownRef.current.contains(event.target)
      ) {
        setShowUserDropdown(false);
      }
    }

    function handleKeyDown(event) {
      if (event.key === 'Escape') {
        setShowWsDropdown(false);
        setShowUserDropdown(false);
      }
    }

    if (showWsDropdown || showUserDropdown) {
      document.addEventListener('mousedown', handleClickOutside);
      document.addEventListener('touchstart', handleClickOutside);
      window.addEventListener('keydown', handleKeyDown);
    }

    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
      document.removeEventListener('touchstart', handleClickOutside);
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [showWsDropdown, showUserDropdown]);

  // Listen to global authChanged / workspaceChanged / openCreateWorkspaceModal events
  useEffect(() => {
    const handleAuthSync = () => {
      setCurrentUser(getLoggedInUser());
      setCurrentWsId(getActiveWorkspaceId());
      setCurrentWsName(getActiveWorkspaceName());
    };
    const handleWorkspaceSync = () => {
      setCurrentWsId(getActiveWorkspaceId());
      setCurrentWsName(getActiveWorkspaceName());
    };
    const handleOpenCreateModal = () => {
      if (!getLoggedInUser()?.id) {
        navigate('/');
        return;
      }
      setCreateWsError(null);
      setShowWsDropdown(false);
      setShowCreateWsModal(true);
    };

    window.addEventListener('authChanged', handleAuthSync);
    window.addEventListener('workspaceChanged', handleWorkspaceSync);
    window.addEventListener('openCreateWorkspaceModal', handleOpenCreateModal);
    return () => {
      window.removeEventListener('authChanged', handleAuthSync);
      window.removeEventListener('workspaceChanged', handleWorkspaceSync);
      window.removeEventListener('openCreateWorkspaceModal', handleOpenCreateModal);
    };
  }, [navigate]);

  // Handle Google OAuth login & Google account-linking callbacks
  useEffect(() => {
    const params = new URLSearchParams(location.search);
    if (params.get('google_auth') === 'success') {
      const googleUserId = params.get('user_id');
      const googleEmail = params.get('email');
      const googleName = params.get('name');
      if (googleUserId) {
        const profile = { id: googleUserId, email: googleEmail, name: googleName };
        setLoggedInUser(profile);
        setCurrentUser(profile);
        setGoogleAuthErrorBanner(null);
        window.dispatchEvent(new Event('authChanged'));
      }
      navigate(location.pathname, { replace: true });
    } else if (params.get('google_linked') === 'success') {
      const linkedEmail = params.get('google_email');
      const requestedTab = params.get('tab');
      setGoogleAuthErrorBanner(null);
      setGoogleLinkedNotice(
        linkedEmail
          ? `Google account (${linkedEmail}) linked! You can now import Google Sheets & Docs.`
          : 'Google account linked! You can now import Google Sheets & Docs.'
      );
      if (requestedTab) {
        window.dispatchEvent(new CustomEvent('switchCompanyTab', { detail: requestedTab }));
      }
      window.dispatchEvent(new Event('authChanged'));
      const cleanUrl = requestedTab
        ? `${location.pathname}?tab=${encodeURIComponent(requestedTab)}`
        : location.pathname;
      navigate(cleanUrl, { replace: true });
    } else if (params.get('google_auth_error') && location.pathname !== '/') {
      setGoogleAuthErrorBanner(params.get('google_auth_error'));
      const requestedTab = params.get('tab');
      const cleanUrl = requestedTab
        ? `${location.pathname}?tab=${encodeURIComponent(requestedTab)}`
        : location.pathname;
      navigate(cleanUrl, { replace: true });
    }
  }, [location.search, navigate, location.pathname]);

  // Strict Workspace Visibility: load workspaces ONLY for the signed-in user ID
  useEffect(() => {
    let mounted = true;

    async function syncUserWorkspaces() {
      if (!currentUser?.id) {
        if (!mounted) return;
        setUserWorkspaces([]);
        clearActiveWorkspace(true);
        setCurrentWsId('');
        setCurrentWsName('');
        setShowWsDropdown(false);
        window.dispatchEvent(new Event('workspaceChanged'));
        return;
      }

      try {
        const list = await getUserWorkspacesApi(currentUser.id);
        if (!mounted || !Array.isArray(list)) return;

        setUserWorkspaces(list);
        const storedWsId = getActiveWorkspaceId();

        if (list.length > 0) {
          const matched = list.find((w) => w.id === storedWsId);
          if (!matched) {
            setActiveWorkspace(list[0].id, list[0].name);
            setCurrentWsId(list[0].id);
            setCurrentWsName(list[0].name);
            window.dispatchEvent(new Event('workspaceChanged'));
          } else {
            setActiveWorkspace(matched.id, matched.name);
            setCurrentWsId(matched.id);
            setCurrentWsName(matched.name);
          }
        } else {
          clearActiveWorkspace(true);
          setCurrentWsId('');
          setCurrentWsName('No Workspace Selected');
          if (storedWsId) {
            window.dispatchEvent(new Event('workspaceChanged'));
          }
        }
      } catch {
        // Keep current state cleanly on transient network issue
      }
    }

    syncUserWorkspaces();
    return () => {
      mounted = false;
    };
  }, [currentUser?.id]);

  // Check Google Auth Status strictly for signed-in user (also re-checks on authChanged)
  useEffect(() => {
    let mounted = true;
    async function checkGoogleStatus() {
      if (!currentUser?.id || isDemoUserAccount(currentUser)) {
        if (mounted) {
          setGoogleAuth({ connected: false, user: null, loading: false });
        }
        return;
      }

      try {
        const res = await getGoogleAuthStatusApi(currentUser.id);
        if (mounted) {
          setGoogleAuth({
            connected: Boolean(res.connected),
            user: res.user || null,
            loading: false,
          });
        }
      } catch {
        if (mounted) {
          setGoogleAuth({ connected: false, user: null, loading: false });
        }
      }
    }

    checkGoogleStatus();
    window.addEventListener('authChanged', checkGoogleStatus);
    return () => {
      mounted = false;
      window.removeEventListener('authChanged', checkGoogleStatus);
    };
  }, [currentUser?.id]);

  // Sync Customer Inquiry right-sidebar state and unread count from CompanyDashboard
  useEffect(() => {
    const handleSidebarState = (e) => {
      if (e?.detail) {
        if (typeof e.detail.open === 'boolean') {
          setIsInquiryDrawerOpen(e.detail.open);
        }
        if (typeof e.detail.unreadCount === 'number') {
          setInquiryUnreadCount(e.detail.unreadCount);
        }
      }
    };
    window.addEventListener('customerInquirySidebarState', handleSidebarState);
    return () => {
      window.removeEventListener('customerInquirySidebarState', handleSidebarState);
    };
  }, []);

  const handleSelectWorkspace = (ws) => {
    setActiveWorkspace(ws.id, ws.name);
    setCurrentWsId(ws.id);
    setCurrentWsName(ws.name);
    setShowWsDropdown(false);
    window.dispatchEvent(new Event('workspaceChanged'));
  };

  const handleCreateWorkspace = async (e) => {
    e.preventDefault();
    setCreateWsError(null);
    const trimmed = newWsName.trim();
    if (!trimmed) {
      setCreateWsError('Please enter a workspace name.');
      return;
    }

    if (!currentUser?.id) {
      setCreateWsError('Please sign in first before creating a new workspace.');
      return;
    }

    setIsCreatingWs(true);
    try {
      const created = await createWorkspaceApi({ name: trimmed, userId: currentUser.id });
      setUserWorkspaces((prev) => [...prev, created]);
      setActiveWorkspace(created.id, created.name);
      setCurrentWsId(created.id);
      setCurrentWsName(created.name);
      setNewWsName('');
      setShowCreateWsModal(false);
      setShowWsDropdown(false);
      window.dispatchEvent(new Event('workspaceChanged'));
    } catch (err) {
      setCreateWsError(err?.message || 'Failed to create workspace.');
    } finally {
      setIsCreatingWs(false);
    }
  };

  const handleOpenRenameModal = (ws) => {
    setRenameWsTarget(ws);
    setRenameWsInput(ws?.name || '');
    setRenameWsError(null);
    setShowWsDropdown(false);
    setShowRenameWsModal(true);
  };

  const handleRenameWorkspace = async (e) => {
    e.preventDefault();
    if (!renameWsTarget || !renameWsInput.trim()) return;
    setIsRenamingWs(true);
    setRenameWsError(null);
    try {
      const updated = await renameWorkspaceApi(renameWsTarget.id, renameWsInput.trim());
      setUserWorkspaces((prev) =>
        prev.map((w) => (w.id === renameWsTarget.id ? { ...w, name: updated.name } : w))
      );
      if (renameWsTarget.id === currentWsId) {
        setCurrentWsName(updated.name);
        setActiveWorkspace(renameWsTarget.id, updated.name);
        window.dispatchEvent(new Event('workspaceChanged'));
      }
      setShowRenameWsModal(false);
      setRenameWsTarget(null);
      setRenameWsInput('');
    } catch (err) {
      setRenameWsError(err?.message || 'Failed to rename workspace.');
    } finally {
      setIsRenamingWs(false);
    }
  };

  const loadWorkspaceShares = async (workspaceId) => {
    setIsLoadingShares(true);
    try {
      const res = await getWorkspaceSharesApi(workspaceId);
      setShareMembers({
        owner: res.owner || null,
        shares: Array.isArray(res.shares) ? res.shares : [],
      });
    } catch (err) {
      setShareWsError(err?.message || 'Failed to load workspace collaborators.');
    } finally {
      setIsLoadingShares(false);
    }
  };

  const handleOpenShareModal = (ws) => {
    setShareWsTarget(ws);
    setShareIdentifier('');
    setShareRole('editor');
    setShareWsError(null);
    setShareWsSuccess(null);
    setShareMembers({ owner: null, shares: [] });
    setShowWsDropdown(false);
    setShowShareWsModal(true);
    if (ws?.id) {
      loadWorkspaceShares(ws.id);
    }
  };

  const handleShareWorkspace = async (e) => {
    e.preventDefault();
    const raw = shareIdentifier.trim();
    if (!shareWsTarget?.id || !raw) return;

    setIsSubmittingShare(true);
    setShareWsError(null);
    setShareWsSuccess(null);

    try {
      const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(raw);
      const payload = isUuid
        ? { userId: raw, role: shareRole }
        : { email: raw, role: shareRole };

      const added = await shareWorkspaceApi(shareWsTarget.id, payload);
      setShareIdentifier('');
      setShareWsSuccess(
        `Shared with ${added?.email || added?.name || added?.user_id || raw} as ${added?.role || shareRole}.`
      );
      await loadWorkspaceShares(shareWsTarget.id);
    } catch (err) {
      setShareWsError(err?.message || 'Failed to share workspace.');
    } finally {
      setIsSubmittingShare(false);
    }
  };

  const handleRevokeShare = async (targetUser) => {
    if (!shareWsTarget?.id || !targetUser?.user_id) return;
    setRevokingUserId(targetUser.user_id);
    setShareWsError(null);
    setShareWsSuccess(null);
    try {
      await revokeWorkspaceShareApi(shareWsTarget.id, targetUser.user_id);
      setShareMembers((prev) => ({
        ...prev,
        shares: prev.shares.filter((m) => m.user_id !== targetUser.user_id),
      }));
      setShareWsSuccess(
        `Removed access for ${targetUser.email || targetUser.name || targetUser.user_id}.`
      );
    } catch (err) {
      setShareWsError(err?.message || 'Failed to revoke workspace access.');
    } finally {
      setRevokingUserId(null);
    }
  };

  const handleGoogleSignInOrLink = async (linkMode = false) => {
    try {
      const url = linkMode && currentUser?.id
        ? await getGoogleAuthUrlApi(currentUser.id, {
            mode: 'link',
            userId: currentUser.id,
            workspaceId: currentWsId,
          })
        : await getGoogleAuthUrlApi('');
      window.location.href = url;
    } catch (err) {
      setGoogleAuthErrorBanner(err?.message || 'Could not start Google authentication.');
    }
  };

  const handleSignOut = () => {
    const departingUserId = currentUser?.id;
    if (hoverPrefetchTimerRef.current) {
      clearTimeout(hoverPrefetchTimerRef.current);
      hoverPrefetchTimerRef.current = null;
    }
    clearAllL1Cache();
    if (departingUserId) {
      clearUserWorkspaceCache(departingUserId);
    }
    setLoggedInUser(null);
    clearActiveWorkspace(true);
    setCurrentUser(null);
    setUserWorkspaces([]);
    setCurrentWsId('');
    setCurrentWsName('');
    setGoogleAuth({ connected: false, user: null, loading: false });
    setShowUserDropdown(false);
    setShowWsDropdown(false);
    window.dispatchEvent(new Event('authChanged'));
    window.dispatchEvent(new Event('workspaceChanged'));
    navigate('/');
  };

  const handleCopyId = async () => {
    if (!currentWsId) return;
    try {
      await navigator.clipboard.writeText(currentWsId);
      setCopiedId(true);
      setTimeout(() => setCopiedId(false), 2000);
    } catch {
      // Fallback
    }
  };

  const isDemoUser = isDemoUserAccount(currentUser);
  const effectiveGoogleConnected = !isDemoUser && googleAuth.connected;

  const effectiveUser = currentUser?.id
    ? {
        ...currentUser,
        picture:
          currentUser.picture ||
          (effectiveGoogleConnected ? googleAuth.user?.picture || null : null),
      }
    : null;
  const userInitials = (effectiveUser?.name || 'User')
    .split(' ')
    .map((n) => n[0])
    .join('')
    .slice(0, 2)
    .toUpperCase();

  return (
    <>
      <header className="top-header">
        {/* Left Cluster: Brand Logo & Title */}
        <div className="header-left-cluster">
          <Link to="/" className="brand-cluster">
            <img
              src={logoImg}
              alt="Echo B2B Assistant"
              className="brand-logo-img"
              style={{
                width: 34,
                height: 34,
                borderRadius: '9px',
                objectFit: 'cover',
                flexShrink: 0,
              }}
            />
            <div className="brand-text-stack">
              <span className="brand-title">Echo B2B Assistant</span>
              <span className="brand-subtitle">Autonomous B2B Operations</span>
            </div>
          </Link>

          {effectiveUser && location.pathname.startsWith('/company') && (
            <>
              <span className="header-divider" aria-hidden="true">/</span>

              <div ref={wsDropdownRef} className="ws-selector-wrap" style={{ position: 'relative' }}>
                <button
                  type="button"
                  className="ws-selector-btn"
                  onClick={() => {
                    setShowUserDropdown(false);
                    setShowWsDropdown((prev) => !prev);
                  }}
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '8px',
                    padding: '6px 12px',
                    borderRadius: '10px',
                    fontSize: '12.5px',
                    fontWeight: 700,
                    color: 'var(--text-primary)',
                    backgroundColor: 'var(--bg-card)',
                    border: '1px solid var(--border-warm)',
                    boxShadow: 'var(--shadow-card)',
                    cursor: 'pointer',
                  }}
                >
                  <Building2 size={14} color="var(--primary-indigo-text)" style={{ flexShrink: 0 }} />
                  <span
                    className="ws-selector-name"
                    style={{
                      maxWidth: '210px',
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    {currentWsName || 'No Workspace Selected'}
                  </span>
                  <ChevronDown
                    size={14}
                    color="var(--text-muted)"
                    style={{
                      flexShrink: 0,
                      transform: showWsDropdown ? 'rotate(180deg)' : 'rotate(0deg)',
                      transition: 'transform 0.18s ease',
                    }}
                  />
                </button>

                <AnimatePresence>
                  {showWsDropdown && (
                    <motion.div
                      key="workspace-dropdown-menu"
                      className="ws-dropdown-menu"
                      initial={{ opacity: 0, scale: 0.95, y: -6 }}
                      animate={{ opacity: 1, scale: 1, y: 0 }}
                      exit={{ opacity: 0, scale: 0.95, y: -4 }}
                      transition={{ duration: 0.16, ease: [0.16, 1, 0.3, 1] }}
                      style={{
                        position: 'absolute',
                        top: 'calc(100% + 6px)',
                        left: 0,
                        transformOrigin: 'top left',
                        backgroundColor: 'var(--bg-panel)',
                        border: '1px solid var(--border-warm)',
                        borderRadius: '12px',
                        boxShadow: '0 16px 38px rgba(0, 0, 0, 0.5)',
                        minWidth: '280px',
                        maxWidth: '340px',
                        zIndex: 100,
                        padding: '8px',
                        display: 'flex',
                        flexDirection: 'column',
                        gap: '4px',
                      }}
                    >
                      <div
                        style={{
                          fontSize: '11px',
                          fontWeight: 700,
                          color: 'var(--text-secondary)',
                          textTransform: 'uppercase',
                          letterSpacing: '0.05em',
                          padding: '4px 8px',
                        }}
                      >
                        Your Workspaces ({userWorkspaces.length})
                      </div>

                      {userWorkspaces.length === 0 ? (
                        <div
                          style={{
                            padding: '10px',
                            fontSize: '12px',
                            color: 'var(--text-secondary)',
                            fontStyle: 'italic',
                          }}
                        >
                          No workspaces found for your account yet.
                        </div>
                      ) : (
                        <div
                          style={{
                            maxHeight: '220px',
                            overflowY: 'auto',
                            display: 'flex',
                            flexDirection: 'column',
                            gap: '2px',
                          }}
                        >
                          {userWorkspaces.map((ws) => (
                            <div
                              key={ws.id}
                              style={{
                                display: 'flex',
                                alignItems: 'center',
                                justifyContent: 'space-between',
                                gap: '4px',
                                borderRadius: '8px',
                                backgroundColor:
                                  ws.id === currentWsId
                                    ? 'var(--accent-lavender-bg)'
                                    : 'transparent',
                                padding: '2px 4px 2px 0',
                              }}
                            >
                              <button
                                type="button"
                                onClick={() => handleSelectWorkspace(ws)}
                                onMouseEnter={() => {
                                  if (!ws.id || ws.id === currentWsId) return;
                                  if (hoverPrefetchTimerRef.current) {
                                    clearTimeout(hoverPrefetchTimerRef.current);
                                  }
                                  hoverPrefetchTimerRef.current = setTimeout(() => {
                                    prefetchWorkspaceContext(ws.id, {
                                      userId: currentUser?.id,
                                    });
                                  }, 140);
                                }}
                                onMouseLeave={() => {
                                  if (hoverPrefetchTimerRef.current) {
                                    clearTimeout(hoverPrefetchTimerRef.current);
                                    hoverPrefetchTimerRef.current = null;
                                  }
                                }}
                                style={{
                                  textAlign: 'left',
                                  padding: '6px 10px',
                                  borderRadius: '8px',
                                  backgroundColor: 'transparent',
                                  border: 'none',
                                  cursor: 'pointer',
                                  display: 'flex',
                                  alignItems: 'center',
                                  justifyContent: 'space-between',
                                  gap: '6px',
                                  flex: 1,
                                  minWidth: 0,
                                }}
                              >
                                <div
                                  style={{
                                    display: 'flex',
                                    flexDirection: 'column',
                                    gap: '2px',
                                    overflow: 'hidden',
                                  }}
                                >
                                  <div style={{ display: 'flex', alignItems: 'center', gap: '6px', minWidth: 0 }}>
                                    <span
                                      style={{
                                        fontSize: '12.5px',
                                        fontWeight: ws.id === currentWsId ? 700 : 500,
                                        color: 'var(--text-primary)',
                                        overflow: 'hidden',
                                        textOverflow: 'ellipsis',
                                        whiteSpace: 'nowrap',
                                      }}
                                    >
                                      {ws.name}
                                    </span>
                                    {ws.is_shared && (
                                      <span
                                        title={`Shared by ${ws.owner_name || ws.owner_email || 'owner'} (${ws.share_role || 'editor'})`}
                                        style={{
                                          fontSize: '10px',
                                          fontWeight: 600,
                                          padding: '1px 6px',
                                          borderRadius: '999px',
                                          backgroundColor: 'var(--accent-lavender-bg)',
                                          color: 'var(--primary-indigo-text)',
                                          border: '1px solid var(--accent-lavender-border)',
                                          flexShrink: 0,
                                        }}
                                      >
                                        Shared
                                      </span>
                                    )}
                                  </div>
                                  <code style={{ fontSize: '10.5px', color: 'var(--text-muted)' }}>
                                    {ws.id.slice(0, 18)}...
                                  </code>
                                </div>
                                {ws.id === currentWsId && (
                                  <Check size={14} color="var(--primary-indigo-text)" style={{ flexShrink: 0 }} />
                                )}
                              </button>
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  handleOpenShareModal(ws);
                                }}
                                title={`Share workspace "${ws.name}"`}
                                aria-label={`Share workspace ${ws.name}`}
                                style={{
                                  padding: '5px',
                                  borderRadius: '6px',
                                  color: 'var(--text-muted)',
                                  background: 'none',
                                  border: 'none',
                                  cursor: 'pointer',
                                  display: 'flex',
                                  alignItems: 'center',
                                  justifyContent: 'center',
                                  flexShrink: 0,
                                }}
                                onMouseEnter={(e) => {
                                  e.currentTarget.style.color = 'var(--primary-indigo-text)';
                                  e.currentTarget.style.backgroundColor = 'var(--accent-lavender-bg)';
                                }}
                                onMouseLeave={(e) => {
                                  e.currentTarget.style.color = 'var(--text-muted)';
                                  e.currentTarget.style.backgroundColor = 'transparent';
                                }}
                              >
                                <Share2 size={12.5} />
                              </button>
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  handleOpenRenameModal(ws);
                                }}
                                title={`Rename workspace "${ws.name}"`}
                                aria-label={`Rename workspace ${ws.name}`}
                                style={{
                                  padding: '5px',
                                  borderRadius: '6px',
                                  color: 'var(--text-muted)',
                                  background: 'none',
                                  border: 'none',
                                  cursor: 'pointer',
                                  display: 'flex',
                                  alignItems: 'center',
                                  justifyContent: 'center',
                                  flexShrink: 0,
                                }}
                                onMouseEnter={(e) => {
                                  e.currentTarget.style.color = 'var(--primary-indigo-text)';
                                  e.currentTarget.style.backgroundColor = 'var(--accent-lavender-bg)';
                                }}
                                onMouseLeave={(e) => {
                                  e.currentTarget.style.color = 'var(--text-muted)';
                                  e.currentTarget.style.backgroundColor = 'transparent';
                                }}
                              >
                                <Pencil size={12.5} />
                              </button>
                            </div>
                          ))}
                        </div>
                      )}

                      <div
                        style={{
                          height: '1px',
                          backgroundColor: 'var(--border-warm)',
                          margin: '4px 0',
                        }}
                      />

                      <button
                        type="button"
                        onClick={() => {
                          setShowWsDropdown(false);
                          setShowCreateWsModal(true);
                        }}
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          gap: '6px',
                          padding: '8px 10px',
                          borderRadius: '8px',
                          backgroundColor: 'var(--bg-subtle-warm)',
                          border: '1px dashed var(--border-warm-strong)',
                          cursor: 'pointer',
                          fontSize: '12px',
                          fontWeight: 600,
                          color: 'var(--primary-indigo-text)',
                          justifyContent: 'center',
                        }}
                      >
                        <Plus size={14} />
                        Create New Workspace
                      </button>
                    </motion.div>
                  )}
                </AnimatePresence>
              </div>
            </>
          )}
        </div>

        {/* Right Cluster: Customer Inquiry Drawer Trigger & User Account */}
        <div className="header-right-cluster">
          {effectiveUser && location.pathname.startsWith('/company') && (
            <button
              type="button"
              className={`inquiry-drawer-trigger-btn ${isInquiryDrawerOpen ? 'is-open' : ''}`}
              onClick={() => {
                setShowWsDropdown(false);
                setShowUserDropdown(false);
                window.dispatchEvent(new Event('toggleCustomerInquirySidebar'));
              }}
              aria-expanded={isInquiryDrawerOpen}
              aria-label="Toggle Customer Inquiry sidebar"
              title="Open Customer Inquiry & Bulk Send Sidebar"
            >
              <MessageSquare size={15} />
              <span className="inquiry-drawer-trigger-label">Customer Inquiry</span>
              {inquiryUnreadCount > 0 && (
                <span className="inquiry-drawer-trigger-badge">
                  {inquiryUnreadCount > 99 ? '99+' : inquiryUnreadCount}
                </span>
              )}
            </button>
          )}

          {effectiveUser ? (
            <div ref={userDropdownRef} className="user-menu-wrap" style={{ position: 'relative' }}>
              <button
                type="button"
                className="user-menu-btn"
                onClick={() => {
                  setShowWsDropdown(false);
                  setShowUserDropdown((prev) => !prev);
                }}
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '8px',
                  padding: '4px 12px 4px 6px',
                  borderRadius: '999px',
                  backgroundColor: 'var(--bg-card)',
                  border: '1px solid var(--border-warm)',
                  boxShadow: 'var(--shadow-card)',
                  cursor: 'pointer',
                }}
              >
                {effectiveUser.picture ? (
                  <img
                    src={effectiveUser.picture}
                    alt={effectiveUser.name}
                    referrerPolicy="no-referrer"
                    className="user-menu-avatar"
                    style={{
                      width: 28,
                      height: 28,
                      borderRadius: '50%',
                      objectFit: 'cover',
                      border: '1.5px solid #10b981',
                      flexShrink: 0,
                    }}
                  />
                ) : (
                  <div
                    className="user-menu-avatar"
                    style={{
                      width: 28,
                      height: 28,
                      borderRadius: '50%',
                      backgroundColor: 'var(--primary-indigo)',
                      color: '#ffffff',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      fontSize: '11px',
                      fontWeight: 700,
                      flexShrink: 0,
                    }}
                  >
                    {userInitials}
                  </div>
                )}
                <div
                  className="user-menu-text"
                  style={{
                    display: 'flex',
                    flexDirection: 'column',
                    alignItems: 'flex-start',
                    textAlign: 'left',
                    lineHeight: 1.15,
                    minWidth: 0,
                  }}
                >
                  <span className="user-menu-name" style={{ fontSize: '12.5px', fontWeight: 700, color: 'var(--text-primary)' }}>
                    {effectiveUser.name}
                  </span>
                  <span
                    className="user-menu-subtext"
                    style={{
                      fontSize: '10px',
                      color: effectiveGoogleConnected ? '#059669' : '#64748b',
                      display: 'flex',
                      alignItems: 'center',
                      gap: '4px',
                      fontWeight: 600,
                    }}
                  >
                    <span
                      style={{
                        width: 6,
                        height: 6,
                        borderRadius: '50%',
                        backgroundColor: effectiveGoogleConnected ? '#10b981' : '#94a3b8',
                        flexShrink: 0,
                      }}
                    />
                    {effectiveGoogleConnected
                      ? 'Google Connected'
                      : isDemoUser
                        ? 'Demo Mode (No Gmail)'
                        : 'Email Signed In'}
                  </span>
                </div>
                <ChevronDown
                  size={13}
                  color="var(--text-muted)"
                  style={{
                    flexShrink: 0,
                    transform: showUserDropdown ? 'rotate(180deg)' : 'rotate(0deg)',
                    transition: 'transform 0.18s ease',
                  }}
                />
              </button>

              <AnimatePresence>
                {showUserDropdown && (
                  <motion.div
                    key="user-dropdown-menu"
                    className="user-dropdown-menu"
                    initial={{ opacity: 0, scale: 0.95, y: -6 }}
                    animate={{ opacity: 1, scale: 1, y: 0 }}
                    exit={{ opacity: 0, scale: 0.95, y: -4 }}
                    transition={{ duration: 0.16, ease: [0.16, 1, 0.3, 1] }}
                    style={{
                      position: 'absolute',
                      top: 'calc(100% + 6px)',
                      right: 0,
                      transformOrigin: 'top right',
                      backgroundColor: 'var(--bg-panel)',
                      border: '1px solid var(--border-warm)',
                      borderRadius: '12px',
                      boxShadow: '0 14px 34px rgba(15, 23, 42, 0.12), 0 2px 6px rgba(15, 23, 42, 0.04)',
                    padding: '12px',
                    minWidth: '250px',
                    zIndex: 100,
                    display: 'flex',
                    flexDirection: 'column',
                    gap: '10px',
                  }}
                >
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '2px' }}>
                    <span style={{ fontSize: '11px', color: 'var(--text-muted)' }}>
                      Signed in as:
                    </span>
                    <strong style={{ fontSize: '13px', color: 'var(--text-primary)' }}>
                      {effectiveUser.name}
                    </strong>
                    <span
                      style={{
                        fontSize: '11.5px',
                        color: 'var(--text-secondary)',
                        wordBreak: 'break-all',
                      }}
                    >
                      {effectiveUser.email}
                    </span>
                  </div>

                  <div style={{ height: '1px', backgroundColor: 'var(--border-warm)' }} />

                  {isDemoUser ? (
                    <div
                      style={{
                        display: 'flex',
                        flexDirection: 'column',
                        gap: '6px',
                        padding: '8px 10px',
                        borderRadius: '8px',
                        backgroundColor: 'var(--bg-subtle-warm)',
                        border: '1px solid var(--border-warm)',
                      }}
                    >
                      <span style={{ fontSize: '11px', color: 'var(--text-secondary)', lineHeight: 1.4 }}>
                        Gmail services are disabled in Demo Mode. To connect Gmail services, sign in with a Google account.
                      </span>
                      <button
                        type="button"
                        onClick={() => handleGoogleSignInOrLink(false)}
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'center',
                          gap: '7px',
                          padding: '7px 10px',
                          borderRadius: '7px',
                          backgroundColor: 'var(--accent-lavender-bg)',
                          border: '1px solid var(--accent-lavender-border)',
                          fontSize: '12px',
                          fontWeight: 600,
                          color: '#a78bfa',
                          cursor: 'pointer',
                        }}
                      >
                        <Link2 size={13} />
                        Sign in with Google Account
                      </button>
                    </div>
                  ) : !effectiveGoogleConnected ? (
                    <button
                      type="button"
                      onClick={() => handleGoogleSignInOrLink(true)}
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        gap: '7px',
                        padding: '7px 10px',
                        borderRadius: '8px',
                        backgroundColor: 'var(--accent-lavender-bg)',
                        border: '1px solid var(--accent-lavender-border)',
                        fontSize: '12px',
                        fontWeight: 600,
                        color: '#a78bfa',
                        cursor: 'pointer',
                      }}
                    >
                      <Link2 size={13} />
                      Connect Google Account
                    </button>
                  ) : null}

                  {currentWsId && (
                    <button
                      type="button"
                      onClick={handleCopyId}
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: '6px',
                        padding: '7px 10px',
                        borderRadius: '8px',
                        backgroundColor: 'var(--bg-subtle-warm)',
                        border: '1px solid var(--border-warm)',
                        fontSize: '11.5px',
                        color: 'var(--text-secondary)',
                        cursor: 'pointer',
                      }}
                    >
                      {copiedId ? <Check size={12} color="#16a34a" /> : <Copy size={12} />}
                      {copiedId ? 'Copied Workspace ID!' : 'Copy Active Workspace ID'}
                    </button>
                  )}

                  <button
                    type="button"
                    onClick={handleSignOut}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: '6px',
                      padding: '7px 10px',
                      fontSize: '12px',
                      color: 'var(--status-error)',
                      border: '1px solid rgba(248, 113, 113, 0.35)',
                      backgroundColor: 'var(--status-error-bg)',
                      borderRadius: '8px',
                      cursor: 'pointer',
                      fontWeight: 600,
                    }}
                  >
                    <LogOut size={13} />
                    Sign Out
                  </button>
                </motion.div>
              )}
            </AnimatePresence>
          </div>
          ) : null}
        </div>
      </header>

      {googleLinkedNotice && (
        <div
          style={{
            margin: '10px 24px 0 24px',
            padding: '9px 14px',
            borderRadius: '10px',
            backgroundColor: 'var(--status-success-bg)',
            border: '1px solid rgba(52, 211, 153, 0.38)',
            color: 'var(--status-success)',
            fontSize: '12.5px',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: '8px',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
            <Check size={15} color="#059669" style={{ flexShrink: 0 }} />
            <span>{googleLinkedNotice}</span>
          </div>
          <button
            type="button"
            onClick={() => setGoogleLinkedNotice(null)}
            style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--status-success)' }}
            aria-label="Dismiss notice"
          >
            <X size={15} />
          </button>
        </div>
      )}

      {googleAuthErrorBanner && (
        <div
          style={{
            margin: '10px 24px 0 24px',
            padding: '9px 14px',
            borderRadius: '10px',
            backgroundColor: 'var(--status-error-bg)',
            border: '1px solid rgba(248, 113, 113, 0.38)',
            color: 'var(--status-error)',
            fontSize: '12.5px',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: '8px',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
            <AlertCircle size={15} style={{ flexShrink: 0 }} />
            <span>Google Sign-In error: {googleAuthErrorBanner}</span>
          </div>
          <button
            type="button"
            onClick={() => setGoogleAuthErrorBanner(null)}
            style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--status-error)' }}
            aria-label="Dismiss Google sign-in error"
          >
            <X size={15} />
          </button>
        </div>
      )}

      {/* Create New Workspace Modal */}
      <AnimatePresence>
        {showCreateWsModal && (
          <motion.div
            className="modal-backdrop"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            onClick={() => setShowCreateWsModal(false)}
          >
            <motion.div
              className="modal-card liquid-glass-modal"
              initial={{ opacity: 0, y: 12 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: 8 }}
              onClick={(e) => e.stopPropagation()}
              style={{ maxWidth: '480px', gap: '14px', borderRadius: '16px' }}
            >
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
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
                    }}
                  >
                    <Building2 size={18} />
                  </div>
                  <div>
                    <h3 style={{ fontSize: '16px', fontWeight: 700, margin: 0 }}>
                      Create New Workspace
                    </h3>
                    <p style={{ fontSize: '12px', color: 'var(--text-secondary)', margin: 0 }}>
                      Add an isolated workspace for inventory, documents, and workflows
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  className="icon-action-btn"
                  onClick={() => setShowCreateWsModal(false)}
                >
                  <X size={18} />
                </button>
              </div>

              {createWsError && (
                <div className="alert-banner error" style={{ fontSize: '12px' }}>
                  <AlertCircle size={14} style={{ flexShrink: 0 }} />
                  <span>{createWsError}</span>
                </div>
              )}

              <form onSubmit={handleCreateWorkspace} style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
                <div className="form-group">
                  <label className="form-label" htmlFor="new-ws-name">
                    Workspace Organization Name <span style={{ color: '#dc2626' }}>*</span>
                  </label>
                  <input
                    id="new-ws-name"
                    type="text"
                    className="form-input"
                    value={newWsName}
                    onChange={(e) => setNewWsName(e.target.value)}
                    placeholder="e.g., Nexus Commercial Logistics, Acme Supply Co."
                    disabled={isCreatingWs}
                    required
                  />
                </div>

                <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '10px' }}>
                  <button
                    type="button"
                    className="btn-warm-outlined"
                    onClick={() => setShowCreateWsModal(false)}
                    disabled={isCreatingWs}
                    style={{ fontSize: '12.5px', padding: '6px 14px' }}
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    className="btn-primary-indigo"
                    disabled={isCreatingWs || !newWsName.trim()}
                    style={{ fontSize: '12.5px', padding: '6px 16px' }}
                  >
                    {isCreatingWs ? (
                      <>
                        <Loader2 size={14} className="spin" />
                        Creating...
                      </>
                    ) : (
                      'Create Workspace'
                    )}
                  </button>
                </div>
              </form>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Rename Workspace Modal */}
      <AnimatePresence>
        {showRenameWsModal && renameWsTarget && (
          <motion.div
            className="modal-backdrop"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            onClick={() => {
              if (!isRenamingWs) {
                setShowRenameWsModal(false);
                setRenameWsTarget(null);
              }
            }}
          >
            <motion.div
              className="modal-card liquid-glass-modal"
              initial={{ opacity: 0, y: 12 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: 8 }}
              onClick={(e) => e.stopPropagation()}
              style={{ maxWidth: '480px', gap: '14px', borderRadius: '16px' }}
            >
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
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
                    }}
                  >
                    <Pencil size={16} />
                  </div>
                  <div>
                    <h3 style={{ fontSize: '16px', fontWeight: 700, margin: 0 }}>
                      Rename Workspace
                    </h3>
                    <p style={{ fontSize: '12px', color: 'var(--text-secondary)', margin: 0 }}>
                      Change the display name for this workspace
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  className="icon-action-btn"
                  disabled={isRenamingWs}
                  onClick={() => {
                    setShowRenameWsModal(false);
                    setRenameWsTarget(null);
                  }}
                  aria-label="Close rename dialog"
                >
                  <X size={18} />
                </button>
              </div>

              {renameWsError && (
                <div className="alert-banner error" style={{ fontSize: '12px' }}>
                  <AlertCircle size={14} style={{ flexShrink: 0 }} />
                  <span>{renameWsError}</span>
                </div>
              )}

              <form onSubmit={handleRenameWorkspace} style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
                <div className="form-group">
                  <label className="form-label" htmlFor="rename-ws-name">
                    Workspace Name <span style={{ color: '#dc2626' }}>*</span>
                  </label>
                  <input
                    id="rename-ws-name"
                    type="text"
                    className="form-input"
                    value={renameWsInput}
                    onChange={(e) => setRenameWsInput(e.target.value)}
                    placeholder="e.g., Nexus Commercial Logistics"
                    disabled={isRenamingWs}
                    required
                    autoFocus
                  />
                </div>

                <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '10px' }}>
                  <button
                    type="button"
                    className="btn-warm-outlined"
                    onClick={() => {
                      setShowRenameWsModal(false);
                      setRenameWsTarget(null);
                    }}
                    disabled={isRenamingWs}
                    style={{ fontSize: '12.5px', padding: '6px 14px' }}
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    className="btn-primary-indigo"
                    disabled={isRenamingWs || !renameWsInput.trim() || renameWsInput.trim() === renameWsTarget.name}
                    style={{ fontSize: '12.5px', padding: '6px 16px' }}
                  >
                    {isRenamingWs ? (
                      <>
                        <Loader2 size={14} className="spin" />
                        Saving...
                      </>
                    ) : (
                      'Save Changes'
                    )}
                  </button>
                </div>
              </form>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Share Workspace Modal */}
      <AnimatePresence>
        {showShareWsModal && shareWsTarget && (
          <motion.div
            className="modal-backdrop"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            onClick={() => {
              if (!isSubmittingShare && !revokingUserId) {
                setShowShareWsModal(false);
                setShareWsTarget(null);
              }
            }}
          >
            <motion.div
              className="modal-card liquid-glass-modal"
              initial={{ opacity: 0, y: 12 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: 8 }}
              onClick={(e) => e.stopPropagation()}
              style={{ maxWidth: '520px', gap: '14px', borderRadius: '16px' }}
            >
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '10px', minWidth: 0 }}>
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
                    <Users size={16} />
                  </div>
                  <div style={{ minWidth: 0 }}>
                    <h3
                      style={{
                        fontSize: '16px',
                        fontWeight: 700,
                        margin: 0,
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                      }}
                    >
                      Share “{shareWsTarget.name}”
                    </h3>
                    <p style={{ fontSize: '12px', color: 'var(--text-secondary)', margin: 0 }}>
                      Collaborators get full access to this workspace&apos;s documents, tables, and history
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  className="icon-action-btn"
                  disabled={isSubmittingShare || Boolean(revokingUserId)}
                  onClick={() => {
                    setShowShareWsModal(false);
                    setShareWsTarget(null);
                  }}
                  aria-label="Close share dialog"
                >
                  <X size={18} />
                </button>
              </div>

              {shareWsError && (
                <div className="alert-banner error" style={{ fontSize: '12px' }}>
                  <AlertCircle size={14} style={{ flexShrink: 0 }} />
                  <span>{shareWsError}</span>
                </div>
              )}

              {shareWsSuccess && (
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: '8px',
                    padding: '8px 12px',
                    borderRadius: '10px',
                    backgroundColor: 'var(--status-success-bg)',
                    border: '1px solid rgba(52, 211, 153, 0.38)',
                    color: 'var(--status-success)',
                    fontSize: '12px',
                    fontWeight: 500,
                  }}
                >
                  <Check size={14} style={{ flexShrink: 0 }} />
                  <span>{shareWsSuccess}</span>
                </div>
              )}

              <form onSubmit={handleShareWorkspace} style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
                <label className="form-label" htmlFor="share-ws-identifier" style={{ marginBottom: 0 }}>
                  Invite User by Email or User ID
                </label>
                <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
                  <input
                    id="share-ws-identifier"
                    type="text"
                    className="form-input"
                    value={shareIdentifier}
                    onChange={(e) => setShareIdentifier(e.target.value)}
                    placeholder="colleague@company.com or user UUID"
                    disabled={isSubmittingShare}
                    style={{ flex: 1, minWidth: 0 }}
                    required
                    autoFocus
                  />
                  <select
                    aria-label="Collaborator role"
                    className="form-input"
                    value={shareRole}
                    onChange={(e) => setShareRole(e.target.value)}
                    disabled={isSubmittingShare}
                    style={{ width: '104px', flexShrink: 0 }}
                  >
                    <option value="editor">Editor</option>
                    <option value="viewer">Viewer</option>
                  </select>
                  <button
                    type="submit"
                    className="btn-primary-indigo"
                    disabled={isSubmittingShare || !shareIdentifier.trim()}
                    style={{ fontSize: '12.5px', padding: '8px 14px', flexShrink: 0 }}
                  >
                    {isSubmittingShare ? (
                      <>
                        <Loader2 size={14} className="spin" />
                        Sharing...
                      </>
                    ) : (
                      'Share'
                    )}
                  </button>
                </div>
              </form>

              <div
                style={{
                  borderTop: '1px solid var(--border-warm)',
                  paddingTop: '12px',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: '8px',
                }}
              >
                <div style={{ fontSize: '11.5px', fontWeight: 700, color: 'var(--text-secondary)', textTransform: 'uppercase', letterSpacing: '0.04em' }}>
                  People With Access
                </div>

                {isLoadingShares ? (
                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '12.5px', color: 'var(--text-muted)', padding: '8px 0' }}>
                    <Loader2 size={14} className="spin" />
                    <span>Loading collaborators...</span>
                  </div>
                ) : (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '6px', maxHeight: '220px', overflowY: 'auto' }}>
                    {shareMembers.owner && (
                      <div
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: '10px',
                          padding: '8px 10px',
                          borderRadius: '10px',
                          backgroundColor: '#fafaf9',
                          border: '1px solid var(--border-warm)',
                        }}
                      >
                        <div style={{ minWidth: 0 }}>
                          <div style={{ fontSize: '12.5px', fontWeight: 600, color: 'var(--text-primary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                            {shareMembers.owner.name || shareMembers.owner.email || shareMembers.owner.user_id}
                          </div>
                          {shareMembers.owner.email && (
                            <div style={{ fontSize: '11px', color: 'var(--text-muted)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                              {shareMembers.owner.email}
                            </div>
                          )}
                        </div>
                        <span
                          style={{
                            fontSize: '11px',
                            fontWeight: 600,
                            padding: '2px 8px',
                            borderRadius: '999px',
                            backgroundColor: '#f3f4f6',
                            color: '#4b5563',
                            flexShrink: 0,
                          }}
                        >
                          Owner
                        </span>
                      </div>
                    )}

                    {shareMembers.shares.length === 0 ? (
                      <div style={{ fontSize: '12px', color: 'var(--text-muted)', padding: '6px 2px' }}>
                        Not shared with anyone else yet.
                      </div>
                    ) : (
                      shareMembers.shares.map((member) => (
                        <div
                          key={member.user_id}
                          style={{
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'space-between',
                            gap: '10px',
                            padding: '8px 10px',
                            borderRadius: '10px',
                            backgroundColor: 'var(--bg-card)',
                            border: '1px solid var(--border-warm)',
                          }}
                        >
                          <div style={{ minWidth: 0, flex: 1 }}>
                            <div style={{ fontSize: '12.5px', fontWeight: 600, color: 'var(--text-primary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                              {member.name || member.email || member.user_id}
                            </div>
                            <div style={{ fontSize: '11px', color: 'var(--text-muted)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                              {member.email || member.user_id}
                            </div>
                          </div>
                          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexShrink: 0 }}>
                            <span
                              style={{
                                fontSize: '11px',
                                fontWeight: 600,
                                padding: '2px 8px',
                                borderRadius: '999px',
                                backgroundColor: 'var(--accent-lavender-bg)',
                                color: 'var(--primary-indigo)',
                                textTransform: 'capitalize',
                              }}
                            >
                              {member.role || 'editor'}
                            </span>
                            <button
                              type="button"
                              onClick={() => handleRevokeShare(member)}
                              disabled={revokingUserId === member.user_id}
                              title="Remove access"
                              aria-label={`Remove access for ${member.email || member.name || member.user_id}`}
                              style={{
                                padding: '5px',
                                borderRadius: '6px',
                                color: '#dc2626',
                                backgroundColor: 'var(--status-error-bg)',
                                border: '1px solid rgba(248, 113, 113, 0.38)',
                                cursor: revokingUserId === member.user_id ? 'wait' : 'pointer',
                                display: 'flex',
                                alignItems: 'center',
                                justifyContent: 'center',
                              }}
                            >
                              {revokingUserId === member.user_id ? (
                                <Loader2 size={13} className="spin" />
                              ) : (
                                <Trash2 size={13} />
                              )}
                            </button>
                          </div>
                        </div>
                      ))
                    )}
                  </div>
                )}
              </div>

              <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                <button
                  type="button"
                  className="btn-warm-outlined"
                  disabled={isSubmittingShare || Boolean(revokingUserId)}
                  onClick={() => {
                    setShowShareWsModal(false);
                    setShareWsTarget(null);
                  }}
                  style={{ fontSize: '12.5px', padding: '6px 14px' }}
                >
                  Done
                </button>
              </div>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>
    </>
  );
}
