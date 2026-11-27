import React, { useState, useEffect } from 'react';
import { apiFetch } from './api/client.ts';

interface User {
  id: string;
  username: string;
  role: string;
  name?: string;
  email?: string;
  totp_enabled: boolean;
  created_at?: number;
}

interface ScreenGroup {
  id: string;
  name: string;
  description?: string;
  playlist_id?: string | null;
  created_at: number;
}

interface PlaylistItem {
  id: string;
  media_id: string;
  duration: number;
  priority?: number;
}

interface Playlist {
  id: string;
  name: string;
  description?: string;
  items: PlaylistItem[];
  created_at: number;
  updated_at: number;
}

interface Screen {
  id: string;
  name: string;
  group_id?: string | null;
  playlist_id?: string | null;
  orientation: string;
  status: string;
  last_heartbeat_at?: number;
  device_id?: string;
}

interface MediaItem {
  id: string;
  name: string;
  type: string;
  mime: string;
  size: number;
  sha256: string;
}

export default function App() {
  const [currentUser, setCurrentUser] = useState<User | null>(null);
  const [loading, setLoading] = useState(true);
  const [tab, setTab] = useState<'screens' | 'groups' | 'playlists' | 'media' | 'audit' | 'settings' | 'users'>('screens');

  // Login & Register form state
  const [username, setUsername] = useState('admin');
  const [password, setPassword] = useState('Admin123456!');
  const [loginError, setLoginError] = useState('');
  const [isRegisterMode, setIsRegisterMode] = useState(false);
  const [regUsername, setRegUsername] = useState('');
  const [regPassword, setRegPassword] = useState('');
  const [regConfirmPassword, setRegConfirmPassword] = useState('');
  const [regName, setRegName] = useState('');
  const [regEmail, setRegEmail] = useState('');
  const [regError, setRegError] = useState('');

  // Captcha state
  const [captchaId, setCaptchaId] = useState('');
  const [captchaSvg, setCaptchaSvg] = useState('');
  const [captchaAnswer, setCaptchaAnswer] = useState('');
  const [captchaLoading, setCaptchaLoading] = useState(false);
  const [captchaError, setCaptchaError] = useState('');

  // Profile modal state
  const [profileModalOpen, setProfileModalOpen] = useState(false);
  const [profileName, setProfileName] = useState('');
  const [profileEmail, setProfileEmail] = useState('');
  const [profileUsername, setProfileUsername] = useState('');
  const [profileCurrentPassword, setProfileCurrentPassword] = useState('');
  const [profileNewPassword, setProfileNewPassword] = useState('');
  const [profileConfirmPassword, setProfileConfirmPassword] = useState('');
  const [profileError, setProfileError] = useState('');
  const [profileSuccess, setProfileSuccess] = useState('');

  // Admin User Management state
  const [usersList, setUsersList] = useState<User[]>([]);
  const [userModalOpen, setUserModalOpen] = useState(false);
  const [editingUserId, setEditingUserId] = useState<string | null>(null);
  const [userFormUsername, setUserFormUsername] = useState('');
  const [userFormPassword, setUserFormPassword] = useState('');
  const [userFormRole, setUserFormRole] = useState<'admin' | 'contributor'>('contributor');
  const [userFormName, setUserFormName] = useState('');
  const [userFormEmail, setUserFormEmail] = useState('');
  const [userModalError, setUserModalError] = useState('');

  // Admin Reset Password Modal
  const [resetModalOpen, setResetModalOpen] = useState(false);
  const [resetTargetUser, setResetTargetUser] = useState<User | null>(null);
  const [resetNewPassword, setResetNewPassword] = useState('');
  const [resetModalError, setResetModalError] = useState('');

  // Data state
  const [screens, setScreens] = useState<Screen[]>([]);
  const [groups, setGroups] = useState<ScreenGroup[]>([]);
  const [playlists, setPlaylists] = useState<Playlist[]>([]);
  const [mediaList, setMediaList] = useState<MediaItem[]>([]);
  const [auditLogs, setAuditLogs] = useState<any[]>([]);
  const [caFingerprint, setCaFingerprint] = useState('');
  const [uploadStatus, setUploadStatus] = useState('');

  // Screen filter & Modals
  const [groupFilter, setGroupFilter] = useState<string>('all');
  const [pairingScreenId, setPairingScreenId] = useState<string | null>(null);
  const [pairingCodeInput, setPairingCodeInput] = useState('');

  // Screen Create/Edit Modal
  const [screenModalOpen, setScreenModalOpen] = useState(false);
  const [editingScreenId, setEditingScreenId] = useState<string | null>(null);
  const [screenFormName, setScreenFormName] = useState('');
  const [screenFormOrientation, setScreenFormOrientation] = useState('landscape');
  const [screenFormGroupId, setScreenFormGroupId] = useState('');
  const [screenFormPlaylistId, setScreenFormPlaylistId] = useState('');

  // Group Create/Edit Modal
  const [groupModalOpen, setGroupModalOpen] = useState(false);
  const [editingGroupId, setEditingGroupId] = useState<string | null>(null);
  const [groupFormName, setGroupFormName] = useState('');
  const [groupFormDescription, setGroupFormDescription] = useState('');
  const [groupFormPlaylistId, setGroupFormPlaylistId] = useState('');

  // Playlist Create/Edit Modal
  const [playlistModalOpen, setPlaylistModalOpen] = useState(false);
  const [editingPlaylistId, setEditingPlaylistId] = useState<string | null>(null);
  const [playlistFormName, setPlaylistFormName] = useState('');
  const [playlistFormDescription, setPlaylistFormDescription] = useState('');
  const [playlistFormItems, setPlaylistFormItems] = useState<PlaylistItem[]>([]);

  // Screenshot Viewer Modal
  const [screenshotModalOpen, setScreenshotModalOpen] = useState(false);
  const [screenshotData, setScreenshotData] = useState<{
    screenName: string;
    imageUrl: string | null;
    capturedAt: number | null;
    loading: boolean;
    error?: string | null;
  }>({ screenName: '', imageUrl: null, capturedAt: null, loading: false });

  useEffect(() => {
    checkAuth();
  }, []);

  async function fetchCaptcha() {
    setCaptchaLoading(true);
    setCaptchaError('');
    try {
      const res = await apiFetch('/api/v1/auth/captcha');
      const id = res.captcha_id || res.id;
      const svg = res.captcha_svg || res.svg;
      if (!id || !svg) {
        throw new Error('Respons captcha tidak valid');
      }
      setCaptchaId(id);
      setCaptchaSvg(svg);
      setCaptchaAnswer('');
    } catch (e: any) {
      console.warn('Gagal memuat captcha:', e);
      setCaptchaError(e.message || 'Gagal memuat captcha');
    } finally {
      setCaptchaLoading(false);
    }
  }

  async function checkAuth() {
    try {
      const data = await apiFetch('/api/v1/auth/me');
      if (data && data.user) {
        setCurrentUser(data.user);
        loadDashboardData();
        if (data.user.role === 'admin') {
          loadUsers();
        }
      } else {
        setCurrentUser(null);
        await fetchCaptcha();
      }
    } catch {
      setCurrentUser(null);
      await fetchCaptcha();
    } finally {
      setLoading(false);
    }
  }

  async function loadDashboardData() {
    try {
      const [screensData, groupsData, playlistsData, mediaData, fingerprintData] = await Promise.all([
        apiFetch('/api/v1/screens').catch(() => []),
        apiFetch('/api/v1/groups').catch(() => []),
        apiFetch('/api/v1/playlists').catch(() => []),
        apiFetch('/api/v1/media').catch(() => []),
        apiFetch('/api/v1/config/fingerprint').catch(() => ({ ca_fingerprint: '' }))
      ]);
      setScreens(screensData);
      setGroups(groupsData);
      setPlaylists(playlistsData);
      setMediaList(mediaData);
      setCaFingerprint(fingerprintData.ca_fingerprint);
    } catch (err: any) {
      console.error('Failed to load dashboard data:', err);
    }
  }

  async function loadUsers() {
    try {
      const data = await apiFetch('/api/v1/users');
      setUsersList(data);
    } catch (e) {
      console.warn('Gagal memuat daftar pengguna:', e);
    }
  }

  async function handleLogin(e: React.FormEvent) {
    e.preventDefault();
    setLoginError('');
    if (!captchaAnswer.trim()) {
      setLoginError('Kode Captcha wajib diisi!');
      return;
    }
    try {
      const res = await apiFetch('/api/v1/auth/login', {
        method: 'POST',
        body: JSON.stringify({
          username,
          password,
          captcha_id: captchaId,
          captcha_answer: captchaAnswer.trim()
        })
      });
      setCurrentUser(res.user);
      loadDashboardData();
      if (res.user.role === 'admin') {
        loadUsers();
      }
    } catch (err: any) {
      setLoginError(err.message || 'Gagal masuk');
      fetchCaptcha();
    }
  }

  async function handleRegister(e: React.FormEvent) {
    e.preventDefault();
    setRegError('');
    if (!regUsername.trim()) {
      setRegError('Username wajib diisi!');
      return;
    }
    if (regPassword.length < 6) {
      setRegError('Kata sandi minimal 6 karakter!');
      return;
    }
    if (regPassword !== regConfirmPassword) {
      setRegError('Konfirmasi kata sandi tidak cocok!');
      return;
    }
    if (!captchaAnswer.trim()) {
      setRegError('Kode Captcha wajib diisi!');
      return;
    }

    try {
      const res = await apiFetch('/api/v1/auth/register', {
        method: 'POST',
        body: JSON.stringify({
          username: regUsername.trim(),
          password: regPassword,
          name: regName.trim() || regUsername.trim(),
          email: regEmail.trim(),
          captcha_id: captchaId,
          captcha_answer: captchaAnswer.trim()
        })
      });
      alert('Registrasi akun berhasil! Selamat datang di CMS Digital Signage.');
      setCurrentUser(res.user);
      loadDashboardData();
    } catch (err: any) {
      setRegError(err.message || 'Registrasi gagal');
      fetchCaptcha();
    }
  }

  async function handleLogout() {
    try {
      await apiFetch('/api/v1/auth/logout', { method: 'POST' });
    } catch (e) {
      console.warn('Logout notification error:', e);
    } finally {
      setCurrentUser(null);
      fetchCaptcha();
    }
  }

  // --- PROFILE MANAGEMENT ---
  function openProfileModal() {
    if (!currentUser) return;
    setProfileName(currentUser.name || currentUser.username);
    setProfileEmail(currentUser.email || '');
    setProfileUsername(currentUser.username);
    setProfileCurrentPassword('');
    setProfileNewPassword('');
    setProfileConfirmPassword('');
    setProfileError('');
    setProfileSuccess('');
    setProfileModalOpen(true);
  }

  async function handleSaveProfile(e: React.FormEvent) {
    e.preventDefault();
    setProfileError('');
    setProfileSuccess('');

    if (profileNewPassword) {
      if (!profileCurrentPassword) {
        setProfileError('Kata sandi saat ini wajib diisi untuk mengubah kata sandi');
        return;
      }
      if (profileNewPassword.length < 6) {
        setProfileError('Kata sandi baru minimal 6 karakter');
        return;
      }
      if (profileNewPassword !== profileConfirmPassword) {
        setProfileError('Konfirmasi kata sandi baru tidak cocok');
        return;
      }
    }

    try {
      const res = await apiFetch('/api/v1/auth/profile', {
        method: 'PUT',
        body: JSON.stringify({
          name: profileName.trim(),
          email: profileEmail.trim(),
          username: profileUsername.trim(),
          current_password: profileCurrentPassword || undefined,
          new_password: profileNewPassword || undefined
        })
      });
      setCurrentUser(res.user);
      setProfileSuccess('Profil dan kata sandi berhasil diperbarui!');
      setProfileCurrentPassword('');
      setProfileNewPassword('');
      setProfileConfirmPassword('');
      setTimeout(() => {
        setProfileModalOpen(false);
      }, 1200);
    } catch (err: any) {
      setProfileError(err.message || 'Gagal memperbarui profil');
    }
  }

  // --- ADMIN USER MANAGEMENT ---
  function openCreateUserModal() {
    setEditingUserId(null);
    setUserFormUsername('');
    setUserFormPassword('');
    setUserFormRole('contributor');
    setUserFormName('');
    setUserFormEmail('');
    setUserModalError('');
    setUserModalOpen(true);
  }

  function openEditUserModal(user: User) {
    setEditingUserId(user.id);
    setUserFormUsername(user.username);
    setUserFormPassword('');
    setUserFormRole((user.role === 'admin' ? 'admin' : 'contributor'));
    setUserFormName(user.name || user.username);
    setUserFormEmail(user.email || '');
    setUserModalError('');
    setUserModalOpen(true);
  }

  async function handleSaveUser(e: React.FormEvent) {
    e.preventDefault();
    setUserModalError('');

    if (!userFormUsername.trim()) {
      setUserModalError('Username wajib diisi');
      return;
    }

    try {
      if (editingUserId) {
        await apiFetch(`/api/v1/users/${editingUserId}`, {
          method: 'PUT',
          body: JSON.stringify({
            username: userFormUsername.trim(),
            name: userFormName.trim(),
            email: userFormEmail.trim(),
            role: userFormRole
          })
        });
      } else {
        if (!userFormPassword || userFormPassword.length < 6) {
          setUserModalError('Kata sandi awal wajib diisi minimal 6 karakter');
          return;
        }
        await apiFetch('/api/v1/users', {
          method: 'POST',
          body: JSON.stringify({
            username: userFormUsername.trim(),
            password: userFormPassword,
            role: userFormRole,
            name: userFormName.trim(),
            email: userFormEmail.trim()
          })
        });
      }
      setUserModalOpen(false);
      loadUsers();
    } catch (err: any) {
      setUserModalError(err.message || 'Gagal menyimpan data pengguna');
    }
  }

  async function handleDeleteUser(user: User) {
    if (!confirm(`Hapus akun pengguna "${user.username}" (${user.role})? Tindakan ini tidak dapat dibatalkan.`)) return;
    try {
      await apiFetch(`/api/v1/users/${user.id}`, { method: 'DELETE' });
      alert(`User "${user.username}" berhasil dihapus.`);
      loadUsers();
    } catch (err: any) {
      alert(`Gagal menghapus user: ${err.message}`);
    }
  }

  function openResetPasswordModal(user: User) {
    setResetTargetUser(user);
    setResetNewPassword('');
    setResetModalError('');
    setResetModalOpen(true);
  }

  async function handleResetPasswordSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!resetTargetUser) return;
    setResetModalError('');

    if (!resetNewPassword || resetNewPassword.length < 6) {
      setResetModalError('Kata sandi baru minimal 6 karakter');
      return;
    }

    try {
      await apiFetch(`/api/v1/users/${resetTargetUser.id}/reset-password`, {
        method: 'POST',
        body: JSON.stringify({ new_password: resetNewPassword })
      });
      alert(`Kata sandi untuk pengguna "${resetTargetUser.username}" berhasil di-reset! Pengguna dapat langsung login dengan kata sandi baru.`);
      setResetModalOpen(false);
    } catch (err: any) {
      setResetModalError(err.message || 'Gagal mereset kata sandi');
    }
  }

  // --- SCREENS MANAGEMENT ---
  function openCreateScreenModal() {
    setEditingScreenId(null);
    setScreenFormName('');
    setScreenFormOrientation('landscape');
    setScreenFormGroupId(groups[0]?.id || '');
    setScreenFormPlaylistId('');
    setScreenModalOpen(true);
  }

  function openEditScreenModal(screen: Screen) {
    setEditingScreenId(screen.id);
    setScreenFormName(screen.name);
    setScreenFormOrientation(screen.orientation);
    setScreenFormGroupId(screen.group_id || '');
    setScreenFormPlaylistId(screen.playlist_id || '');
    setScreenModalOpen(true);
  }

  async function handleSaveScreen(e: React.FormEvent) {
    e.preventDefault();
    if (!screenFormName.trim()) {
      alert('Nama layar wajib diisi');
      return;
    }

    try {
      if (editingScreenId) {
        await apiFetch(`/api/v1/screens/${editingScreenId}`, {
          method: 'PUT',
          body: JSON.stringify({
            name: screenFormName.trim(),
            orientation: screenFormOrientation,
            group_id: screenFormGroupId || null,
            playlist_id: screenFormPlaylistId || null
          })
        });
      } else {
        await apiFetch('/api/v1/screens', {
          method: 'POST',
          body: JSON.stringify({
            name: screenFormName.trim(),
            orientation: screenFormOrientation,
            group_id: screenFormGroupId || null,
            playlist_id: screenFormPlaylistId || null
          })
        });
      }
      setScreenModalOpen(false);
      loadDashboardData();
    } catch (err: any) {
      alert(`Gagal menyimpan layar: ${err.message}`);
    }
  }

  async function handleDeleteScreen(screenId: string, screenName: string) {
    if (!confirm(`Hapus layar "${screenName}"? Node yang terhubung akan terputus.`)) return;
    try {
      await apiFetch(`/api/v1/screens/${screenId}`, { method: 'DELETE' });
      loadDashboardData();
    } catch (err: any) {
      alert(`Gagal menghapus layar: ${err.message}`);
    }
  }

  async function handleUnpairScreen(screenId: string, screenName: string) {
    if (!confirm(`Lepas tautan layar "${screenName}"? Node player yang terpasang akan kembali ke layar setup.`)) return;
    try {
      await apiFetch(`/api/v1/screens/${screenId}/unpair`, { method: 'POST' });
      alert('Tautan layar berhasil dilepas!');
      loadDashboardData();
    } catch (err: any) {
      alert(`Gagal melepas tautan: ${err.message}`);
    }
  }

  async function handlePairScreen(e: React.FormEvent) {
    e.preventDefault();
    if (!pairingScreenId || !pairingCodeInput.trim()) return;
    try {
      await apiFetch(`/api/v1/screens/${pairingScreenId}/pair`, {
        method: 'POST',
        body: JSON.stringify({ code: pairingCodeInput.trim().toUpperCase() })
      });
      alert('Layar berhasil dipasangkan (paired)!');
      setPairingScreenId(null);
      setPairingCodeInput('');
      loadDashboardData();
    } catch (err: any) {
      alert(`Gagal pairing: ${err.message}`);
    }
  }

  async function handleSendCommand(screenId: string, cmd: string) {
    try {
      const res = await apiFetch(`/api/v1/screens/${screenId}/commands`, {
        method: 'POST',
        body: JSON.stringify({ cmd })
      });
      if (res && res.sent) {
        alert(`Perintah ${cmd} berhasil dikirim ke layar!`);
      } else {
        alert(`Perintah ${cmd} telah dijadwalkan (layar offline / antrean).`);
      }
    } catch (err: any) {
      alert(`Gagal mengirim perintah: ${err.message}`);
    }
  }

  async function handleTakeScreenshot(screenId: string, screenName: string) {
    setScreenshotData({ screenName, imageUrl: null, capturedAt: null, loading: true, error: null });
    setScreenshotModalOpen(true);

    try {
      // 1. Get initial screenshot timestamp to detect new capture without clock skew
      let initialCapturedAt: number | null = null;
      try {
        const initialRes = await apiFetch(`/api/v1/screens/${screenId}/screenshot`);
        initialCapturedAt = initialRes?.captured_at || null;
      } catch {}

      // 2. Send command to screen
      const cmdRes = await apiFetch(`/api/v1/screens/${screenId}/commands`, {
        method: 'POST',
        body: JSON.stringify({ cmd: 'cmd.screenshot' })
      });

      if (!cmdRes.sent) {
        setScreenshotData({
          screenName,
          imageUrl: null,
          capturedAt: null,
          loading: false,
          error: `Layar saat ini tidak terhubung langsung ke WebSocket (status: ${cmdRes.screen_status || 'offline'}). Pastikan player pada http://localhost:5174 sedang aktif dan terhubung ke server.`
        });
        return;
      }

      let captured = false;

      // 3. Poll up to 16 times (8 seconds) for incoming uploaded screenshot
      for (let i = 0; i < 16; i++) {
        await new Promise((r) => setTimeout(r, 500));
        try {
          const res = await apiFetch(`/api/v1/screens/${screenId}/screenshot`);
          if (res && res.screenshot) {
            // New screenshot arrived if captured_at changed or if we had no initial screenshot
            if (res.captured_at && res.captured_at !== initialCapturedAt) {
              setScreenshotData({
                screenName,
                imageUrl: res.screenshot,
                capturedAt: res.captured_at,
                loading: false,
                error: null
              });
              captured = true;
              break;
            }
          }
        } catch {}
      }

      if (!captured) {
        // Fetch latest available screenshot if any
        try {
          const res = await apiFetch(`/api/v1/screens/${screenId}/screenshot`);
          if (res && res.screenshot) {
            setScreenshotData({
              screenName,
              imageUrl: res.screenshot,
              capturedAt: res.captured_at,
              loading: false,
              error: 'Menampilkan tangkapan layar tersimpan terakhir.'
            });
            return;
          }
        } catch {}

        setScreenshotData({
          screenName,
          imageUrl: null,
          capturedAt: null,
          loading: false,
          error: 'Layar belum merespons permintaan tangkapan layar. Pastikan layar sedang aktif dan terhubung ke server.'
        });
      }
    } catch (err: any) {
      setScreenshotData({
        screenName,
        imageUrl: null,
        capturedAt: null,
        loading: false,
        error: `Gagal mengambil screenshot: ${err.message}`
      });
    }
  }

  async function handleReloadGroup(groupId: string, groupName: string) {
    if (!confirm(`Muat ulang seluruh layar di dalam kelompok "${groupName}"?`)) return;
    try {
      const res = await apiFetch(`/api/v1/groups/${groupId}/reload`, { method: 'POST' });
      alert(`Berhasil mengirim perintah reload ke ${res.sent_count} dari ${res.total_screens} layar di kelompok "${groupName}".`);
    } catch (err: any) {
      alert(`Gagal memuat ulang kelompok: ${err.message}`);
    }
  }

  // --- GROUPS MANAGEMENT ---
  function openCreateGroupModal() {
    setEditingGroupId(null);
    setGroupFormName('');
    setGroupFormDescription('');
    setGroupFormPlaylistId(playlists[0]?.id || '');
    setGroupModalOpen(true);
  }

  function openEditGroupModal(group: ScreenGroup) {
    setEditingGroupId(group.id);
    setGroupFormName(group.name);
    setGroupFormDescription(group.description || '');
    setGroupFormPlaylistId(group.playlist_id || '');
    setGroupModalOpen(true);
  }

  async function handleSaveGroup(e: React.FormEvent) {
    e.preventDefault();
    if (!groupFormName.trim()) {
      alert('Nama kelompok layar wajib diisi');
      return;
    }

    try {
      if (editingGroupId) {
        await apiFetch(`/api/v1/groups/${editingGroupId}`, {
          method: 'PUT',
          body: JSON.stringify({
            name: groupFormName.trim(),
            description: groupFormDescription.trim(),
            playlist_id: groupFormPlaylistId || null
          })
        });
      } else {
        await apiFetch('/api/v1/groups', {
          method: 'POST',
          body: JSON.stringify({
            name: groupFormName.trim(),
            description: groupFormDescription.trim(),
            playlist_id: groupFormPlaylistId || null
          })
        });
      }
      setGroupModalOpen(false);
      loadDashboardData();
    } catch (err: any) {
      alert(`Gagal menyimpan kelompok: ${err.message}`);
    }
  }

  async function handleDeleteGroup(groupId: string, groupName: string) {
    if (!confirm(`Hapus kelompok "${groupName}"? Layar dalam kelompok ini akan menjadi tanpa kelompok.`)) return;
    try {
      await apiFetch(`/api/v1/groups/${groupId}`, { method: 'DELETE' });
      loadDashboardData();
    } catch (err: any) {
      alert(`Gagal menghapus kelompok: ${err.message}`);
    }
  }

  // --- PLAYLISTS MANAGEMENT ---
  function openCreatePlaylistModal() {
    setEditingPlaylistId(null);
    setPlaylistFormName('');
    setPlaylistFormDescription('');
    setPlaylistFormItems([]);
    setPlaylistModalOpen(true);
  }

  function openEditPlaylistModal(playlist: Playlist) {
    setEditingPlaylistId(playlist.id);
    setPlaylistFormName(playlist.name);
    setPlaylistFormDescription(playlist.description || '');
    setPlaylistFormItems([...playlist.items]);
    setPlaylistModalOpen(true);
  }

  function addMediaToPlaylist(mediaId: string) {
    const m = mediaList.find((x) => x.id === mediaId);
    if (!m) return;
    const newItem: PlaylistItem = {
      id: `pl-item-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      media_id: mediaId,
      duration: m.type === 'video' ? 30 : 10,
      priority: 0
    };
    setPlaylistFormItems([...playlistFormItems, newItem]);
  }

  function removePlaylistItem(index: number) {
    const updated = [...playlistFormItems];
    updated.splice(index, 1);
    setPlaylistFormItems(updated);
  }

  function updatePlaylistItemDuration(index: number, duration: number) {
    const updated = [...playlistFormItems];
    updated[index] = { ...updated[index], duration: Math.max(1, duration) };
    setPlaylistFormItems(updated);
  }

  async function handleSavePlaylist(e: React.FormEvent) {
    e.preventDefault();
    if (!playlistFormName.trim()) {
      alert('Nama playlist wajib diisi');
      return;
    }

    try {
      if (editingPlaylistId) {
        await apiFetch(`/api/v1/playlists/${editingPlaylistId}`, {
          method: 'PUT',
          body: JSON.stringify({
            name: playlistFormName.trim(),
            description: playlistFormDescription.trim(),
            items: playlistFormItems
          })
        });
      } else {
        await apiFetch('/api/v1/playlists', {
          method: 'POST',
          body: JSON.stringify({
            name: playlistFormName.trim(),
            description: playlistFormDescription.trim(),
            items: playlistFormItems
          })
        });
      }
      setPlaylistModalOpen(false);
      loadDashboardData();
    } catch (err: any) {
      alert(`Gagal menyimpan playlist: ${err.message}`);
    }
  }

  async function handleDeletePlaylist(playlistId: string, playlistName: string) {
    if (!confirm(`Hapus playlist "${playlistName}"? Layar/kelompok yang menggunakan playlist ini akan kembali ke media default.`)) return;
    try {
      await apiFetch(`/api/v1/playlists/${playlistId}`, { method: 'DELETE' });
      loadDashboardData();
    } catch (err: any) {
      alert(`Gagal menghapus playlist: ${err.message}`);
    }
  }

  // --- MEDIA MANAGEMENT ---
  async function handleFileUpload(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;

    setUploadStatus('Mengunggah...');
    const formData = new FormData();
    formData.append('file', file);

    try {
      const res = await fetch('/api/v1/media/upload', {
        method: 'POST',
        body: formData,
        credentials: 'include'
      });
      if (!res.ok) throw new Error('Upload gagal');
      setUploadStatus('Unggahan berhasil!');
      loadDashboardData();
    } catch (err: any) {
      setUploadStatus(`Error: ${err.message}`);
    }
  }

  async function handleDeleteMedia(mediaId: string, mediaName: string) {
    if (!confirm(`Hapus media "${mediaName}"?`)) return;
    try {
      await apiFetch(`/api/v1/media/${mediaId}`, { method: 'DELETE' });
      loadDashboardData();
    } catch (err: any) {
      alert(`Gagal menghapus media: ${err.message}`);
    }
  }

  if (loading) {
    return <div style={{ padding: '2rem', background: '#0f172a', minHeight: '100vh', color: '#fff' }}>Memuat CMS...</div>;
  }

  if (!currentUser) {
    return (
      <div style={{ display: 'flex', justifyContent: 'center', alignItems: 'center', minHeight: '100vh', background: '#0f172a', padding: '1.5rem' }}>
        <div style={{ background: '#1e293b', padding: '2.5rem', borderRadius: '8px', width: '420px', border: '1px solid #334155', boxShadow: '0 10px 25px -5px rgba(0, 0, 0, 0.5)' }}>
          <div style={{ textAlign: 'center', marginBottom: '1.5rem' }}>
            <span style={{ fontSize: '2.5rem' }}>📺</span>
            <h2 style={{ color: '#38bdf8', marginTop: '0.5rem', fontSize: '1.5rem' }}>CMS Digital Signage</h2>
            <p style={{ color: '#94a3b8', fontSize: '0.85rem', marginTop: '0.2rem' }}>Pusat Kontrol Layar & Manajemen Konten</p>
          </div>

          {/* Switcher Tab */}
          <div style={{ display: 'flex', background: '#0f172a', borderRadius: '6px', padding: '0.25rem', marginBottom: '1.5rem', border: '1px solid #334155' }}>
            <button
              type="button"
              onClick={() => { setIsRegisterMode(false); setLoginError(''); setRegError(''); if (!captchaSvg) fetchCaptcha(); }}
              style={{
                flex: 1,
                padding: '0.5rem',
                border: 'none',
                borderRadius: '4px',
                background: !isRegisterMode ? '#0284c7' : 'transparent',
                color: '#fff',
                fontWeight: !isRegisterMode ? 'bold' : 'normal',
                cursor: 'pointer',
                fontSize: '0.85rem'
              }}
            >
              Masuk (Login)
            </button>
            <button
              type="button"
              onClick={() => { setIsRegisterMode(true); setLoginError(''); setRegError(''); if (!captchaSvg) fetchCaptcha(); }}
              style={{
                flex: 1,
                padding: '0.5rem',
                border: 'none',
                borderRadius: '4px',
                background: isRegisterMode ? '#0284c7' : 'transparent',
                color: '#fff',
                fontWeight: isRegisterMode ? 'bold' : 'normal',
                cursor: 'pointer',
                fontSize: '0.85rem'
              }}
            >
              Daftar Pengguna Baru
            </button>
          </div>

          {!isRegisterMode ? (
            /* FORM LOGIN */
            <form onSubmit={handleLogin}>
              {loginError && (
                <div style={{ color: '#ef4444', marginBottom: '1rem', fontSize: '0.85rem', background: 'rgba(239,68,68,0.1)', border: '1px solid rgba(239,68,68,0.3)', padding: '0.6rem 0.8rem', borderRadius: '4px', lineHeight: 1.4 }}>
                  {loginError}
                </div>
              )}
              <div style={{ marginBottom: '1rem' }}>
                <label style={{ display: 'block', marginBottom: '0.35rem', fontSize: '0.85rem', color: '#94a3b8' }}>Username</label>
                <input
                  type="text"
                  placeholder="Username Anda"
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                  style={{ width: '100%', padding: '0.65rem', background: '#0f172a', border: '1px solid #334155', color: '#fff', borderRadius: '4px' }}
                />
              </div>
              <div style={{ marginBottom: '1.25rem' }}>
                <label style={{ display: 'block', marginBottom: '0.35rem', fontSize: '0.85rem', color: '#94a3b8' }}>Kata Sandi</label>
                <input
                  type="password"
                  placeholder="Kata Sandi Anda"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  style={{ width: '100%', padding: '0.65rem', background: '#0f172a', border: '1px solid #334155', color: '#fff', borderRadius: '4px' }}
                />
              </div>

              {/* CAPTCHA ANTI-BOT */}
              <div style={{ marginBottom: '1.5rem', background: '#090d16', padding: '0.85rem', borderRadius: '6px', border: '1px solid #334155' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.5rem' }}>
                  <label style={{ fontSize: '0.8rem', color: '#94a3b8', fontWeight: 600 }}>🔒 Verifikasi Captcha Anti-Bot</label>
                  <button
                    type="button"
                    onClick={fetchCaptcha}
                    disabled={captchaLoading}
                    style={{ background: 'transparent', border: 'none', color: '#38bdf8', fontSize: '0.8rem', cursor: 'pointer', display: 'flex', alignItems: 'center', gap: '0.2rem' }}
                  >
                    🔄 Muat Ulang
                  </button>
                </div>

                <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem', marginBottom: '0.65rem' }}>
                  <div
                    style={{
                      border: '1px solid #334155',
                      borderRadius: '4px',
                      overflow: 'hidden',
                      width: '160px',
                      height: '50px',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      background: '#090d16',
                      cursor: captchaError ? 'pointer' : 'default'
                    }}
                    onClick={captchaError ? fetchCaptcha : undefined}
                    title={captchaError ? 'Klik untuk memuat ulang captcha' : undefined}
                  >
                    {captchaLoading ? (
                      <div style={{ padding: '8px', color: '#38bdf8', fontSize: '11px', textAlign: 'center' }}>
                        Memuat...
                      </div>
                    ) : captchaError ? (
                      <div style={{ padding: '4px', color: '#ef4444', fontSize: '10px', textAlign: 'center', lineHeight: 1.2 }}>
                        ⚠️ Gagal memuat.<br /><span style={{ textDecoration: 'underline' }}>Klik coba lagi</span>
                      </div>
                    ) : captchaSvg ? (
                      <div
                        style={{ width: '160px', height: '50px', display: 'flex' }}
                        dangerouslySetInnerHTML={{ __html: captchaSvg }}
                      />
                    ) : (
                      <div
                        style={{ padding: '8px', color: '#38bdf8', fontSize: '11px', textAlign: 'center', cursor: 'pointer' }}
                        onClick={fetchCaptcha}
                      >
                        Klik untuk memuat
                      </div>
                    )}
                  </div>
                  <span style={{ fontSize: '0.75rem', color: '#64748b', lineHeight: 1.3 }}>
                    Ketik 5 karakter yang tampak pada gambar
                  </span>
                </div>

                <input
                  type="text"
                  maxLength={6}
                  placeholder="Masukkan 5 kode captcha"
                  value={captchaAnswer}
                  onChange={(e) => setCaptchaAnswer(e.target.value)}
                  style={{ width: '100%', padding: '0.6rem', background: '#0f172a', border: '1px solid #334155', color: '#38bdf8', fontWeight: 'bold', letterSpacing: '2px', textAlign: 'center', borderRadius: '4px', textTransform: 'uppercase' }}
                />
              </div>

              <button
                type="submit"
                style={{ width: '100%', padding: '0.75rem', background: '#38bdf8', color: '#0f172a', border: 'none', borderRadius: '4px', fontWeight: 'bold', cursor: 'pointer', fontSize: '0.95rem' }}
              >
                Masuk
              </button>

              <div style={{ marginTop: '1.25rem', padding: '0.75rem', background: '#0f172a', borderRadius: '6px', border: '1px solid #334155', textAlign: 'center', fontSize: '0.8rem', color: '#94a3b8' }}>
                Kredensial bawaan awal:<br />
                Username: <strong style={{ color: '#38bdf8' }}>admin</strong> | Password: <strong style={{ color: '#38bdf8' }}>Admin123456!</strong>
              </div>
            </form>
          ) : (
            /* FORM REGISTER */
            <form onSubmit={handleRegister}>
              {regError && (
                <div style={{ color: '#ef4444', marginBottom: '1rem', fontSize: '0.85rem', background: 'rgba(239,68,68,0.1)', border: '1px solid rgba(239,68,68,0.3)', padding: '0.6rem 0.8rem', borderRadius: '4px', lineHeight: 1.4 }}>
                  {regError}
                </div>
              )}
              <div style={{ marginBottom: '0.85rem' }}>
                <label style={{ display: 'block', marginBottom: '0.3rem', fontSize: '0.85rem', color: '#94a3b8' }}>Nama Lengkap (Opsional)</label>
                <input
                  type="text"
                  placeholder="Nama Lengkap Anda"
                  value={regName}
                  onChange={(e) => setRegName(e.target.value)}
                  style={{ width: '100%', padding: '0.6rem', background: '#0f172a', border: '1px solid #334155', color: '#fff', borderRadius: '4px' }}
                />
              </div>
              <div style={{ marginBottom: '0.85rem' }}>
                <label style={{ display: 'block', marginBottom: '0.3rem', fontSize: '0.85rem', color: '#94a3b8' }}>Email (Opsional)</label>
                <input
                  type="email"
                  placeholder="alamat@email.com"
                  value={regEmail}
                  onChange={(e) => setRegEmail(e.target.value)}
                  style={{ width: '100%', padding: '0.6rem', background: '#0f172a', border: '1px solid #334155', color: '#fff', borderRadius: '4px' }}
                />
              </div>
              <div style={{ marginBottom: '0.85rem' }}>
                <label style={{ display: 'block', marginBottom: '0.3rem', fontSize: '0.85rem', color: '#94a3b8' }}>Username *</label>
                <input
                  type="text"
                  placeholder="Username login (min 3 karakter)"
                  value={regUsername}
                  onChange={(e) => setRegUsername(e.target.value)}
                  style={{ width: '100%', padding: '0.6rem', background: '#0f172a', border: '1px solid #334155', color: '#fff', borderRadius: '4px' }}
                />
              </div>
              <div style={{ marginBottom: '0.85rem' }}>
                <label style={{ display: 'block', marginBottom: '0.3rem', fontSize: '0.85rem', color: '#94a3b8' }}>Kata Sandi *</label>
                <input
                  type="password"
                  placeholder="Minimal 6 karakter"
                  value={regPassword}
                  onChange={(e) => setRegPassword(e.target.value)}
                  style={{ width: '100%', padding: '0.6rem', background: '#0f172a', border: '1px solid #334155', color: '#fff', borderRadius: '4px' }}
                />
              </div>
              <div style={{ marginBottom: '1rem' }}>
                <label style={{ display: 'block', marginBottom: '0.3rem', fontSize: '0.85rem', color: '#94a3b8' }}>Konfirmasi Kata Sandi *</label>
                <input
                  type="password"
                  placeholder="Ulangi kata sandi"
                  value={regConfirmPassword}
                  onChange={(e) => setRegConfirmPassword(e.target.value)}
                  style={{ width: '100%', padding: '0.6rem', background: '#0f172a', border: '1px solid #334155', color: '#fff', borderRadius: '4px' }}
                />
              </div>

              {/* CAPTCHA ANTI-BOT */}
              <div style={{ marginBottom: '1.25rem', background: '#090d16', padding: '0.85rem', borderRadius: '6px', border: '1px solid #334155' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.5rem' }}>
                  <label style={{ fontSize: '0.8rem', color: '#94a3b8', fontWeight: 600 }}>🔒 Verifikasi Captcha Anti-Bot</label>
                  <button
                    type="button"
                    onClick={fetchCaptcha}
                    disabled={captchaLoading}
                    style={{ background: 'transparent', border: 'none', color: '#38bdf8', fontSize: '0.8rem', cursor: 'pointer', display: 'flex', alignItems: 'center', gap: '0.2rem' }}
                  >
                    🔄 Muat Ulang
                  </button>
                </div>

                <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem', marginBottom: '0.65rem' }}>
                  <div
                    style={{
                      border: '1px solid #334155',
                      borderRadius: '4px',
                      overflow: 'hidden',
                      width: '160px',
                      height: '50px',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      background: '#090d16',
                      cursor: captchaError ? 'pointer' : 'default'
                    }}
                    onClick={captchaError ? fetchCaptcha : undefined}
                    title={captchaError ? 'Klik untuk memuat ulang captcha' : undefined}
                  >
                    {captchaLoading ? (
                      <div style={{ padding: '8px', color: '#38bdf8', fontSize: '11px', textAlign: 'center' }}>
                        Memuat...
                      </div>
                    ) : captchaError ? (
                      <div style={{ padding: '4px', color: '#ef4444', fontSize: '10px', textAlign: 'center', lineHeight: 1.2 }}>
                        ⚠️ Gagal memuat.<br /><span style={{ textDecoration: 'underline' }}>Klik coba lagi</span>
                      </div>
                    ) : captchaSvg ? (
                      <div
                        style={{ width: '160px', height: '50px', display: 'flex' }}
                        dangerouslySetInnerHTML={{ __html: captchaSvg }}
                      />
                    ) : (
                      <div
                        style={{ padding: '8px', color: '#38bdf8', fontSize: '11px', textAlign: 'center', cursor: 'pointer' }}
                        onClick={fetchCaptcha}
                      >
                        Klik untuk memuat
                      </div>
                    )}
                  </div>
                  <span style={{ fontSize: '0.75rem', color: '#64748b', lineHeight: 1.3 }}>
                    Ketik 5 karakter yang tampak pada gambar
                  </span>
                </div>

                <input
                  type="text"
                  maxLength={6}
                  placeholder="Masukkan 5 kode captcha"
                  value={captchaAnswer}
                  onChange={(e) => setCaptchaAnswer(e.target.value)}
                  style={{ width: '100%', padding: '0.6rem', background: '#0f172a', border: '1px solid #334155', color: '#38bdf8', fontWeight: 'bold', letterSpacing: '2px', textAlign: 'center', borderRadius: '4px', textTransform: 'uppercase' }}
                />
              </div>

              <button
                type="submit"
                style={{ width: '100%', padding: '0.75rem', background: '#22c55e', color: '#0f172a', border: 'none', borderRadius: '4px', fontWeight: 'bold', cursor: 'pointer', fontSize: '0.95rem' }}
              >
                Daftar Akun Kontributor
              </button>

              <div style={{ marginTop: '1rem', textAlign: 'center' }}>
                <button
                  type="button"
                  onClick={() => { setIsRegisterMode(false); setLoginError(''); setRegError(''); }}
                  style={{ background: 'transparent', border: 'none', color: '#94a3b8', fontSize: '0.85rem', cursor: 'pointer', textDecoration: 'underline' }}
                >
                  Sudah punya akun? Masuk di sini
                </button>
              </div>
            </form>
          )}
        </div>
      </div>
    );
  }

  // Filtered screens
  const filteredScreens = groupFilter === 'all'
    ? screens
    : screens.filter((s) => s.group_id === groupFilter);

  return (
    <div style={{ display: 'flex', minHeight: '100vh', background: '#0f172a', color: '#f8fafc' }}>
      {/* Sidebar */}
      <aside style={{ width: '260px', background: '#1e293b', borderRight: '1px solid #334155', padding: '1.5rem 1rem', display: 'flex', flexDirection: 'column' }}>
        <h3 style={{ color: '#38bdf8', marginBottom: '1.5rem', paddingLeft: '0.5rem', display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
          <span>📺</span> Signage Admin
        </h3>
        <nav style={{ display: 'flex', flexDirection: 'column', gap: '0.4rem' }}>
          <button
            onClick={() => setTab('screens')}
            style={{
              textAlign: 'left',
              padding: '0.65rem 1rem',
              background: tab === 'screens' ? '#0284c7' : 'transparent',
              color: '#fff',
              border: 'none',
              borderRadius: '6px',
              cursor: 'pointer',
              fontWeight: tab === 'screens' ? 'bold' : 'normal'
            }}
          >
            🖥️ Daftar Layar ({screens.length})
          </button>
          <button
            onClick={() => setTab('groups')}
            style={{
              textAlign: 'left',
              padding: '0.65rem 1rem',
              background: tab === 'groups' ? '#0284c7' : 'transparent',
              color: '#fff',
              border: 'none',
              borderRadius: '6px',
              cursor: 'pointer',
              fontWeight: tab === 'groups' ? 'bold' : 'normal'
            }}
          >
            👥 Kelompok Layar ({groups.length})
          </button>
          <button
            onClick={() => setTab('playlists')}
            style={{
              textAlign: 'left',
              padding: '0.65rem 1rem',
              background: tab === 'playlists' ? '#0284c7' : 'transparent',
              color: '#fff',
              border: 'none',
              borderRadius: '6px',
              cursor: 'pointer',
              fontWeight: tab === 'playlists' ? 'bold' : 'normal'
            }}
          >
            📑 Playlist ({playlists.length})
          </button>
          <button
            onClick={() => setTab('media')}
            style={{
              textAlign: 'left',
              padding: '0.65rem 1rem',
              background: tab === 'media' ? '#0284c7' : 'transparent',
              color: '#fff',
              border: 'none',
              borderRadius: '6px',
              cursor: 'pointer',
              fontWeight: tab === 'media' ? 'bold' : 'normal'
            }}
          >
            🎬 Media Library ({mediaList.length})
          </button>
          <button
            onClick={() => setTab('audit')}
            style={{
              textAlign: 'left',
              padding: '0.65rem 1rem',
              background: tab === 'audit' ? '#0284c7' : 'transparent',
              color: '#fff',
              border: 'none',
              borderRadius: '6px',
              cursor: 'pointer',
              fontWeight: tab === 'audit' ? 'bold' : 'normal'
            }}
          >
            📝 Audit Log
          </button>

          {/* TAB MANAJEMEN PENGGUNA (ADMIN ONLY) */}
          {currentUser.role === 'admin' && (
            <button
              onClick={() => {
                setTab('users');
                loadUsers();
              }}
              style={{
                textAlign: 'left',
                padding: '0.65rem 1rem',
                background: tab === 'users' ? '#0284c7' : 'transparent',
                color: '#fff',
                border: 'none',
                borderRadius: '6px',
                cursor: 'pointer',
                fontWeight: tab === 'users' ? 'bold' : 'normal'
              }}
            >
              👥 Manajemen Pengguna ({usersList.length})
            </button>
          )}

          <button
            onClick={() => setTab('settings')}
            style={{
              textAlign: 'left',
              padding: '0.65rem 1rem',
              background: tab === 'settings' ? '#0284c7' : 'transparent',
              color: '#fff',
              border: 'none',
              borderRadius: '6px',
              cursor: 'pointer',
              fontWeight: tab === 'settings' ? 'bold' : 'normal'
            }}
          >
            ⚙️ Pengaturan & CA
          </button>
        </nav>

        <div style={{ marginTop: 'auto', paddingTop: '1.5rem', borderTop: '1px solid #334155' }}>
          <div style={{ fontSize: '0.85rem', color: '#94a3b8', marginBottom: '0.75rem', paddingLeft: '0.5rem' }}>
            <div style={{ color: '#64748b', fontSize: '0.75rem' }}>Pengguna Aktif:</div>
            <strong style={{ color: '#fff', fontSize: '0.95rem' }}>{currentUser.name || currentUser.username}</strong>
            <div style={{ marginTop: '0.3rem' }}>
              <span
                style={{
                  display: 'inline-block',
                  fontSize: '0.75rem',
                  padding: '0.15rem 0.5rem',
                  borderRadius: '4px',
                  background: currentUser.role === 'admin' ? '#991b1b' : '#0369a1',
                  color: '#fff',
                  fontWeight: 'bold'
                }}
              >
                {currentUser.role === 'admin' ? '🛡️ Administrator' : '✍️ Kontributor'}
              </span>
            </div>
          </div>

          <button
            onClick={openProfileModal}
            style={{ width: '100%', padding: '0.55rem', background: '#334155', color: '#38bdf8', border: '1px solid #475569', borderRadius: '6px', cursor: 'pointer', fontWeight: 'bold', marginBottom: '0.5rem', fontSize: '0.85rem' }}
          >
            👤 Profil & Kata Sandi
          </button>

          <button
            onClick={handleLogout}
            style={{ width: '100%', padding: '0.55rem', background: '#dc2626', color: '#fff', border: 'none', borderRadius: '6px', cursor: 'pointer', fontWeight: 'bold', fontSize: '0.85rem' }}
          >
            Keluar (Logout)
          </button>
        </div>
      </aside>

      {/* Main Content */}
      <main style={{ flex: 1, padding: '2rem', overflowY: 'auto' }}>
        {/* TAB SCREENS */}
        {tab === 'screens' && (
          <div>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '1.5rem', flexWrap: 'wrap', gap: '1rem' }}>
              <div>
                <h2>Daftar Layar (Digital Signage Screens)</h2>
                <p style={{ color: '#94a3b8', fontSize: '0.9rem', marginTop: '0.2rem' }}>
                  Atur layar individual, kelompokkan ke dalam grup, dan tetapkan playlist video yang akan ditayangkan.
                </p>
              </div>
              <div style={{ display: 'flex', gap: '0.75rem', alignItems: 'center' }}>
                <select
                  value={groupFilter}
                  onChange={(e) => setGroupFilter(e.target.value)}
                  style={{ padding: '0.55rem', background: '#1e293b', border: '1px solid #334155', color: '#fff', borderRadius: '6px' }}
                >
                  <option value="all">Semua Kelompok ({screens.length})</option>
                  {groups.map((g) => (
                    <option key={g.id} value={g.id}>
                      {g.name}
                    </option>
                  ))}
                </select>
                <button
                  onClick={openCreateScreenModal}
                  style={{ padding: '0.55rem 1.1rem', background: '#38bdf8', color: '#0f172a', border: 'none', borderRadius: '6px', cursor: 'pointer', fontWeight: 'bold' }}
                >
                  + Tambah Layar
                </button>
              </div>
            </div>

            {filteredScreens.length === 0 ? (
              <div style={{ background: '#1e293b', padding: '3rem', textAlign: 'center', borderRadius: '8px', border: '1px solid #334155', color: '#94a3b8' }}>
                Tidak ada layar yang sesuai. Klik <strong>+ Tambah Layar</strong> untuk menambahkan layar baru.
              </div>
            ) : (
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(340px, 1fr))', gap: '1.25rem' }}>
                {filteredScreens.map((screen) => {
                  const grp = groups.find((g) => g.id === screen.group_id);
                  const directPl = playlists.find((p) => p.id === screen.playlist_id);
                  const groupPl = grp && grp.playlist_id ? playlists.find((p) => p.id === grp.playlist_id) : undefined;
                  const activePlName = directPl ? `${directPl.name} (Khusus Layar)` : groupPl ? `${groupPl.name} (Dari Kelompok)` : 'Semua Media Default';

                  return (
                    <div key={screen.id} style={{ background: '#1e293b', border: '1px solid #334155', borderRadius: '8px', padding: '1.25rem', display: 'flex', flexDirection: 'column' }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: '0.75rem' }}>
                        <div>
                          <strong style={{ fontSize: '1.1rem', color: '#f8fafc' }}>{screen.name}</strong>
                          <div style={{ fontSize: '0.8rem', color: '#94a3b8', marginTop: '0.2rem' }}>
                            ID: <span style={{ fontFamily: 'monospace' }}>{screen.id}</span>
                          </div>
                        </div>
                        <span
                          style={{
                            padding: '0.25rem 0.6rem',
                            borderRadius: '4px',
                            fontSize: '0.75rem',
                            fontWeight: 'bold',
                            background: screen.status === 'playing' ? '#15803d' : screen.status === 'locked' ? '#b45309' : '#b91c1c',
                            color: '#fff'
                          }}
                        >
                          {screen.status.toUpperCase()}
                        </span>
                      </div>

                      <div style={{ background: '#0f172a', padding: '0.75rem', borderRadius: '6px', fontSize: '0.85rem', marginBottom: '1rem', border: '1px solid #1e293b' }}>
                        <div style={{ marginBottom: '0.4rem' }}>
                          <span style={{ color: '#94a3b8' }}>Kelompok: </span>
                          <strong>{grp ? grp.name : '— Tanpa Kelompok —'}</strong>
                        </div>
                        <div style={{ marginBottom: '0.4rem' }}>
                          <span style={{ color: '#94a3b8' }}>Playlist Tayang: </span>
                          <strong style={{ color: directPl ? '#38bdf8' : groupPl ? '#a855f7' : '#94a3b8' }}>
                            {activePlName}
                          </strong>
                        </div>
                        <div style={{ marginBottom: '0.4rem' }}>
                          <span style={{ color: '#94a3b8' }}>Orientasi: </span>
                          <span style={{ textTransform: 'capitalize' }}>{screen.orientation}</span>
                        </div>
                        <div>
                          <span style={{ color: '#94a3b8' }}>Node Device: </span>
                          <span style={{ fontFamily: 'monospace' }}>
                            {screen.device_id ? `${screen.device_id.slice(0, 12)}...` : 'Belum dipasangkan'}
                          </span>
                        </div>
                      </div>

                      <div style={{ marginTop: 'auto', display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
                        {!screen.device_id ? (
                          <button
                            onClick={() => setPairingScreenId(screen.id)}
                            style={{ padding: '0.4rem 0.8rem', background: '#38bdf8', color: '#0f172a', border: 'none', borderRadius: '4px', cursor: 'pointer', fontWeight: 'bold', fontSize: '0.8rem' }}
                          >
                            🔗 Pasangkan (Pair)
                          </button>
                        ) : (
                          <>
                            <button
                              onClick={() => handleSendCommand(screen.id, 'cmd.reload')}
                              style={{ padding: '0.35rem 0.6rem', background: '#334155', color: '#fff', border: 'none', borderRadius: '4px', cursor: 'pointer', fontSize: '0.75rem' }}
                              title="Muat ulang layar dan putar kembali playlist tanpa meminta pairing ulang"
                            >
                              🔄 Reload
                            </button>
                            <button
                              onClick={() => handleTakeScreenshot(screen.id, screen.name)}
                              style={{ padding: '0.35rem 0.6rem', background: '#334155', color: '#fff', border: 'none', borderRadius: '4px', cursor: 'pointer', fontSize: '0.75rem' }}
                              title="Ambil tangkapan layar langsung dari monitor ini"
                            >
                              📸 Screenshot
                            </button>
                            <button
                              onClick={() => handleUnpairScreen(screen.id, screen.name)}
                              style={{ padding: '0.35rem 0.6rem', background: '#b91c1c', color: '#fff', border: 'none', borderRadius: '4px', cursor: 'pointer', fontSize: '0.75rem' }}
                              title="Lepas tautan node dari layar ini"
                            >
                              ❌ Lepas
                            </button>
                          </>
                        )}
                        <button
                          onClick={() => openEditScreenModal(screen)}
                          style={{ padding: '0.35rem 0.6rem', background: '#0284c7', color: '#fff', border: 'none', borderRadius: '4px', cursor: 'pointer', fontSize: '0.75rem', marginLeft: 'auto' }}
                        >
                          ✏️ Ubah
                        </button>
                        <button
                          onClick={() => handleDeleteScreen(screen.id, screen.name)}
                          style={{ padding: '0.35rem 0.6rem', background: '#ef4444', color: '#fff', border: 'none', borderRadius: '4px', cursor: 'pointer', fontSize: '0.75rem' }}
                        >
                          🗑️ Hapus
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {/* TAB GROUPS */}
        {tab === 'groups' && (
          <div>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '1.5rem', flexWrap: 'wrap', gap: '1rem' }}>
              <div>
                <h2>Kelompok Layar (Screen Groups)</h2>
                <p style={{ color: '#94a3b8', fontSize: '0.9rem', marginTop: '0.2rem' }}>
                  Layar dalam satu kelompok secara otomatis menampilkan playlist video yang sama.
                </p>
              </div>
              <button
                onClick={openCreateGroupModal}
                style={{ padding: '0.55rem 1.1rem', background: '#38bdf8', color: '#0f172a', border: 'none', borderRadius: '6px', cursor: 'pointer', fontWeight: 'bold' }}
              >
                + Buat Kelompok Baru
              </button>
            </div>

            {groups.length === 0 ? (
              <div style={{ background: '#1e293b', padding: '3rem', textAlign: 'center', borderRadius: '8px', border: '1px solid #334155', color: '#94a3b8' }}>
                Belum ada kelompok layar. Klik <strong>+ Buat Kelompok Baru</strong> untuk mengelompokkan layar.
              </div>
            ) : (
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(340px, 1fr))', gap: '1.25rem' }}>
                {groups.map((group) => {
                  const assignedPl = playlists.find((p) => p.id === group.playlist_id);
                  const memberScreens = screens.filter((s) => s.group_id === group.id);

                  return (
                    <div key={group.id} style={{ background: '#1e293b', border: '1px solid #334155', borderRadius: '8px', padding: '1.25rem', display: 'flex', flexDirection: 'column' }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: '0.5rem' }}>
                        <strong style={{ fontSize: '1.1rem', color: '#f8fafc' }}>{group.name}</strong>
                        <span style={{ background: '#0284c7', color: '#fff', fontSize: '0.75rem', padding: '0.2rem 0.5rem', borderRadius: '4px', fontWeight: 'bold' }}>
                          {memberScreens.length} Layar
                        </span>
                      </div>
                      <p style={{ color: '#94a3b8', fontSize: '0.85rem', marginBottom: '1rem', minHeight: '2.5rem' }}>
                        {group.description || 'Tidak ada deskripsi.'}
                      </p>

                      <div style={{ background: '#0f172a', padding: '0.75rem', borderRadius: '6px', fontSize: '0.85rem', marginBottom: '1rem' }}>
                        <div style={{ marginBottom: '0.4rem' }}>
                          <span style={{ color: '#94a3b8' }}>Playlist Kelompok: </span>
                          <strong style={{ color: assignedPl ? '#a855f7' : '#94a3b8' }}>
                            {assignedPl ? assignedPl.name : '— Belum Ditentukan (Media Default) —'}
                          </strong>
                        </div>
                        <div>
                          <span style={{ color: '#94a3b8' }}>Anggota Layar: </span>
                          <span style={{ fontSize: '0.8rem' }}>
                            {memberScreens.length === 0
                              ? 'Belum ada layar dimasukkan'
                              : memberScreens.map((s) => s.name).join(', ')}
                          </span>
                        </div>
                      </div>

                      <div style={{ marginTop: 'auto', display: 'flex', gap: '0.5rem', justifyContent: 'flex-end', alignItems: 'center' }}>
                        <button
                          onClick={() => handleReloadGroup(group.id, group.name)}
                          style={{ padding: '0.4rem 0.8rem', background: '#334155', color: '#fff', border: 'none', borderRadius: '4px', cursor: 'pointer', fontSize: '0.8rem', marginRight: 'auto' }}
                          title="Muat ulang seluruh layar dalam kelompok ini sekaligus"
                        >
                          🔄 Reload Kelompok
                        </button>
                        <button
                          onClick={() => openEditGroupModal(group)}
                          style={{ padding: '0.4rem 0.8rem', background: '#0284c7', color: '#fff', border: 'none', borderRadius: '4px', cursor: 'pointer', fontSize: '0.8rem' }}
                        >
                          ✏️ Ubah Kelompok
                        </button>
                        <button
                          onClick={() => handleDeleteGroup(group.id, group.name)}
                          style={{ padding: '0.4rem 0.8rem', background: '#ef4444', color: '#fff', border: 'none', borderRadius: '4px', cursor: 'pointer', fontSize: '0.8rem' }}
                        >
                          🗑️ Hapus
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {/* TAB PLAYLISTS */}
        {tab === 'playlists' && (
          <div>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '1.5rem', flexWrap: 'wrap', gap: '1rem' }}>
              <div>
                <h2>Manajemen Playlist Video & Gambar</h2>
                <p style={{ color: '#94a3b8', fontSize: '0.9rem', marginTop: '0.2rem' }}>
                  Buat susunan urutan video atau gambar beserta durasi tayang masing-masing konten.
                </p>
              </div>
              <button
                onClick={openCreatePlaylistModal}
                style={{ padding: '0.55rem 1.1rem', background: '#38bdf8', color: '#0f172a', border: 'none', borderRadius: '6px', cursor: 'pointer', fontWeight: 'bold' }}
              >
                + Buat Playlist Baru
              </button>
            </div>

            {playlists.length === 0 ? (
              <div style={{ background: '#1e293b', padding: '3rem', textAlign: 'center', borderRadius: '8px', border: '1px solid #334155', color: '#94a3b8' }}>
                Belum ada playlist dibuat. Klik <strong>+ Buat Playlist Baru</strong> untuk menyusun tayangan video.
              </div>
            ) : (
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(360px, 1fr))', gap: '1.25rem' }}>
                {playlists.map((playlist) => {
                  const totalDuration = playlist.items.reduce((acc, curr) => acc + (curr.duration || 10), 0);
                  const assignedToGroups = groups.filter((g) => g.playlist_id === playlist.id);
                  const assignedToScreens = screens.filter((s) => s.playlist_id === playlist.id);

                  return (
                    <div key={playlist.id} style={{ background: '#1e293b', border: '1px solid #334155', borderRadius: '8px', padding: '1.25rem', display: 'flex', flexDirection: 'column' }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: '0.5rem' }}>
                        <div>
                          <strong style={{ fontSize: '1.15rem', color: '#f8fafc' }}>{playlist.name}</strong>
                          <div style={{ fontSize: '0.8rem', color: '#94a3b8', marginTop: '0.2rem' }}>
                            {playlist.items.length} Item Konten | Total: ~{totalDuration} Detik
                          </div>
                        </div>
                      </div>
                      <p style={{ color: '#94a3b8', fontSize: '0.85rem', marginBottom: '0.75rem' }}>
                        {playlist.description || 'Tidak ada deskripsi.'}
                      </p>

                      <div style={{ background: '#0f172a', padding: '0.75rem', borderRadius: '6px', fontSize: '0.8rem', marginBottom: '1rem', flex: 1 }}>
                        <div style={{ fontWeight: 'bold', marginBottom: '0.5rem', color: '#38bdf8' }}>Urutan Konten:</div>
                        {playlist.items.length === 0 ? (
                          <div style={{ color: '#64748b' }}>Belum ada item dalam playlist ini.</div>
                        ) : (
                          <ol style={{ paddingLeft: '1.2rem', margin: 0 }}>
                            {playlist.items.map((it, idx) => {
                              const m = mediaList.find((x) => x.id === it.media_id);
                              return (
                                <li key={idx} style={{ marginBottom: '0.3rem' }}>
                                  {m ? m.name : it.media_id} ({m?.type || 'media'}, <strong>{it.duration}s</strong>)
                                </li>
                              );
                            })}
                          </ol>
                        )}
                      </div>

                      <div style={{ fontSize: '0.75rem', color: '#94a3b8', marginBottom: '1rem' }}>
                        Digunakan oleh: <strong>{assignedToGroups.length} Kelompok</strong>, <strong>{assignedToScreens.length} Layar Mandiri</strong>
                      </div>

                      <div style={{ display: 'flex', gap: '0.5rem', justifyContent: 'flex-end' }}>
                        <button
                          onClick={() => openEditPlaylistModal(playlist)}
                          style={{ padding: '0.4rem 0.8rem', background: '#0284c7', color: '#fff', border: 'none', borderRadius: '4px', cursor: 'pointer', fontSize: '0.8rem' }}
                        >
                          ✏️ Kelola Konten
                        </button>
                        <button
                          onClick={() => handleDeletePlaylist(playlist.id, playlist.name)}
                          style={{ padding: '0.4rem 0.8rem', background: '#ef4444', color: '#fff', border: 'none', borderRadius: '4px', cursor: 'pointer', fontSize: '0.8rem' }}
                        >
                          🗑️ Hapus
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {/* TAB MEDIA */}
        {tab === 'media' && (
          <div>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '1.5rem' }}>
              <div>
                <h2>Media Library</h2>
                <p style={{ color: '#94a3b8', fontSize: '0.9rem', marginTop: '0.2rem' }}>
                  Unggah video (MP4) atau gambar (PNG, JPG) untuk digunakan pada playlist.
                </p>
              </div>
              <div>
                <label style={{ padding: '0.55rem 1.1rem', background: '#38bdf8', color: '#0f172a', borderRadius: '6px', cursor: 'pointer', fontWeight: 'bold' }}>
                  + Unggah Berkas Media
                  <input type="file" onChange={handleFileUpload} accept="video/*,image/*" style={{ display: 'none' }} />
                </label>
              </div>
            </div>
            {uploadStatus && <div style={{ marginBottom: '1rem', color: '#38bdf8', background: '#1e293b', padding: '0.6rem', borderRadius: '4px' }}>{uploadStatus}</div>}

            <table style={{ width: '100%', borderCollapse: 'collapse', background: '#1e293b', borderRadius: '6px', overflow: 'hidden' }}>
              <thead>
                <tr style={{ borderBottom: '1px solid #334155', textAlign: 'left', background: '#0f172a' }}>
                  <th style={{ padding: '0.8rem' }}>Nama Berkas</th>
                  <th style={{ padding: '0.8rem' }}>Tipe</th>
                  <th style={{ padding: '0.8rem' }}>Ukuran</th>
                  <th style={{ padding: '0.8rem' }}>SHA-256</th>
                  <th style={{ padding: '0.8rem', textAlign: 'right' }}>Aksi</th>
                </tr>
              </thead>
              <tbody>
                {mediaList.length === 0 ? (
                  <tr>
                    <td colSpan={5} style={{ padding: '2rem', textAlign: 'center', color: '#94a3b8' }}>
                      Belum ada media diunggah. Klik <strong>+ Unggah Berkas Media</strong> di atas.
                    </td>
                  </tr>
                ) : (
                  mediaList.map((m) => (
                    <tr key={m.id} style={{ borderBottom: '1px solid #334155' }}>
                      <td style={{ padding: '0.8rem' }}>
                        <strong>{m.name}</strong>
                      </td>
                      <td style={{ padding: '0.8rem' }}>
                        <span style={{ padding: '0.2rem 0.5rem', borderRadius: '4px', background: m.type === 'video' ? '#0284c7' : '#15803d', fontSize: '0.75rem', fontWeight: 'bold' }}>
                          {m.type.toUpperCase()}
                        </span>
                      </td>
                      <td style={{ padding: '0.8rem' }}>{(m.size / (1024 * 1024)).toFixed(2)} MB</td>
                      <td style={{ padding: '0.8rem', fontFamily: 'monospace', fontSize: '0.8rem', color: '#94a3b8' }}>{m.sha256.slice(0, 16)}...</td>
                      <td style={{ padding: '0.8rem', textAlign: 'right' }}>
                        <button
                          onClick={() => handleDeleteMedia(m.id, m.name)}
                          style={{ padding: '0.35rem 0.6rem', background: '#ef4444', color: '#fff', border: 'none', borderRadius: '4px', cursor: 'pointer', fontSize: '0.75rem' }}
                        >
                          Hapus
                        </button>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        )}

        {/* TAB AUDIT */}
        {tab === 'audit' && (
          <div>
            <h2 style={{ marginBottom: '1.5rem' }}>Audit Log & Keamanan</h2>
            <table style={{ width: '100%', borderCollapse: 'collapse', background: '#1e293b', borderRadius: '6px' }}>
              <thead>
                <tr style={{ borderBottom: '1px solid #334155', textAlign: 'left', background: '#0f172a' }}>
                  <th style={{ padding: '0.8rem' }}>Waktu</th>
                  <th style={{ padding: '0.8rem' }}>Aksi</th>
                  <th style={{ padding: '0.8rem' }}>Target</th>
                  <th style={{ padding: '0.8rem' }}>Detail</th>
                </tr>
              </thead>
              <tbody>
                {auditLogs.length === 0 ? (
                  <tr>
                    <td colSpan={4} style={{ padding: '2rem', textAlign: 'center', color: '#94a3b8' }}>
                      Belum ada riwayat audit log.
                    </td>
                  </tr>
                ) : (
                  auditLogs.map((log) => (
                    <tr key={log.id} style={{ borderBottom: '1px solid #334155' }}>
                      <td style={{ padding: '0.8rem', fontSize: '0.85rem' }}>{new Date(log.ts).toLocaleString('id-ID')}</td>
                      <td style={{ padding: '0.8rem' }}>{log.action}</td>
                      <td style={{ padding: '0.8rem' }}>{log.target_type}:{log.target_id}</td>
                      <td style={{ padding: '0.8rem', fontSize: '0.85rem' }}>{JSON.stringify(log.details)}</td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        )}

        {/* TAB SETTINGS */}
        {tab === 'settings' && (
          <div>
            <h2 style={{ marginBottom: '1.5rem' }}>Pengaturan Server & Keamanan</h2>
            <div style={{ background: '#1e293b', border: '1px solid #334155', borderRadius: '6px', padding: '1.5rem', marginBottom: '1.5rem' }}>
              <h3 style={{ marginBottom: '0.5rem', color: '#38bdf8' }}>Root CA SHA-256 Fingerprint</h3>
              <p style={{ fontSize: '0.85rem', color: '#94a3b8', marginBottom: '1rem' }}>
                Gunakan sidik jari sertifikat CA internal ini saat teknisi melakukan Setup di Node:
              </p>
              <div style={{ padding: '0.8rem', background: '#0f172a', border: '1px solid #334155', fontFamily: 'monospace', borderRadius: '4px', wordBreak: 'break-all' }}>
                {caFingerprint || 'Loading...'}
              </div>
            </div>
          </div>
        )}

        {/* TAB USERS (ADMIN ONLY) */}
        {tab === 'users' && currentUser.role === 'admin' && (
          <div>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '1.5rem', flexWrap: 'wrap', gap: '1rem' }}>
              <div>
                <h2>👥 Manajemen Pengguna & Hak Akses</h2>
                <p style={{ color: '#94a3b8', fontSize: '0.9rem', marginTop: '0.2rem' }}>
                  Kelola akun pengguna, penetapan peran (Admin & Kontributor), dan fasilitas reset kata sandi pengguna.
                </p>
              </div>
              <button
                onClick={openCreateUserModal}
                style={{ padding: '0.55rem 1.1rem', background: '#38bdf8', color: '#0f172a', border: 'none', borderRadius: '6px', cursor: 'pointer', fontWeight: 'bold' }}
              >
                + Tambah Pengguna Baru
              </button>
            </div>

            <div style={{ background: '#1e293b', border: '1px solid #334155', borderRadius: '8px', overflow: 'hidden' }}>
              <table style={{ width: '100%', borderCollapse: 'collapse', textAlign: 'left' }}>
                <thead>
                  <tr style={{ background: '#0f172a', borderBottom: '1px solid #334155', color: '#94a3b8', fontSize: '0.85rem' }}>
                    <th style={{ padding: '0.85rem 1rem' }}>Nama & Username</th>
                    <th style={{ padding: '0.85rem 1rem' }}>Peran (Role)</th>
                    <th style={{ padding: '0.85rem 1rem' }}>Email</th>
                    <th style={{ padding: '0.85rem 1rem' }}>Tanggal Dibuat</th>
                    <th style={{ padding: '0.85rem 1rem', textAlign: 'right' }}>Aksi</th>
                  </tr>
                </thead>
                <tbody>
                  {usersList.length === 0 ? (
                    <tr>
                      <td colSpan={5} style={{ padding: '2.5rem', textAlign: 'center', color: '#94a3b8' }}>
                        Tidak ada data pengguna terdaftar.
                      </td>
                    </tr>
                  ) : (
                    usersList.map((u) => {
                      const isSelf = u.id === currentUser.id;
                      return (
                        <tr key={u.id} style={{ borderBottom: '1px solid #334155', background: isSelf ? 'rgba(56, 189, 248, 0.04)' : 'transparent' }}>
                          <td style={{ padding: '0.85rem 1rem' }}>
                            <div style={{ fontWeight: 'bold', color: '#f8fafc' }}>{u.name || u.username}</div>
                            <div style={{ fontSize: '0.8rem', color: '#94a3b8' }}>
                              @{u.username} {isSelf && <span style={{ color: '#38bdf8', fontSize: '0.75rem', fontWeight: 600 }}>(Akun Anda)</span>}
                            </div>
                          </td>
                          <td style={{ padding: '0.85rem 1rem' }}>
                            <span
                              style={{
                                display: 'inline-block',
                                padding: '0.2rem 0.6rem',
                                borderRadius: '4px',
                                fontSize: '0.75rem',
                                fontWeight: 'bold',
                                background: u.role === 'admin' ? '#991b1b' : '#0369a1',
                                color: '#fff'
                              }}
                            >
                              {u.role === 'admin' ? '🛡️ Admin' : '✍️ Kontributor'}
                            </span>
                          </td>
                          <td style={{ padding: '0.85rem 1rem', fontSize: '0.85rem', color: u.email ? '#e2e8f0' : '#64748b' }}>
                            {u.email || '—'}
                          </td>
                          <td style={{ padding: '0.85rem 1rem', fontSize: '0.85rem', color: '#94a3b8' }}>
                            {u.created_at ? new Date(u.created_at).toLocaleDateString('id-ID', { year: 'numeric', month: 'short', day: 'numeric' }) : '—'}
                          </td>
                          <td style={{ padding: '0.85rem 1rem', textAlign: 'right' }}>
                            <div style={{ display: 'inline-flex', gap: '0.4rem', justifyContent: 'flex-end' }}>
                              <button
                                onClick={() => openResetPasswordModal(u)}
                                title="Reset kata sandi pengguna ini"
                                style={{ padding: '0.35rem 0.65rem', background: '#d97706', color: '#fff', border: 'none', borderRadius: '4px', cursor: 'pointer', fontSize: '0.75rem', fontWeight: 600 }}
                              >
                                🔑 Reset Password
                              </button>
                              <button
                                onClick={() => openEditUserModal(u)}
                                title="Ubah data pengguna"
                                style={{ padding: '0.35rem 0.65rem', background: '#334155', color: '#38bdf8', border: 'none', borderRadius: '4px', cursor: 'pointer', fontSize: '0.75rem' }}
                              >
                                ✏️ Ubah
                              </button>
                              {!isSelf && (
                                <button
                                  onClick={() => handleDeleteUser(u)}
                                  title="Hapus pengguna ini"
                                  style={{ padding: '0.35rem 0.65rem', background: '#ef4444', color: '#fff', border: 'none', borderRadius: '4px', cursor: 'pointer', fontSize: '0.75rem' }}
                                >
                                  🗑️ Hapus
                                </button>
                              )}
                            </div>
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </main>

      {/* MODAL: SCREEN CREATE / EDIT */}
      {screenModalOpen && (
        <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.7)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 999 }}>
          <form onSubmit={handleSaveScreen} style={{ background: '#1e293b', padding: '2rem', borderRadius: '8px', width: '440px', border: '1px solid #334155' }}>
            <h3 style={{ marginBottom: '1rem', color: '#38bdf8' }}>{editingScreenId ? 'Ubah Pengaturan Layar' : 'Tambah Layar Baru'}</h3>
            <div style={{ marginBottom: '1rem' }}>
              <label style={{ display: 'block', fontSize: '0.85rem', color: '#94a3b8', marginBottom: '0.3rem' }}>Nama Layar</label>
              <input
                type="text"
                placeholder="Contoh: Layar Lobby Utama"
                value={screenFormName}
                onChange={(e) => setScreenFormName(e.target.value)}
                style={{ width: '100%', padding: '0.6rem', background: '#0f172a', border: '1px solid #334155', color: '#fff', borderRadius: '4px' }}
              />
            </div>
            <div style={{ marginBottom: '1rem' }}>
              <label style={{ display: 'block', fontSize: '0.85rem', color: '#94a3b8', marginBottom: '0.3rem' }}>Orientasi Layar</label>
              <select
                value={screenFormOrientation}
                onChange={(e) => setScreenFormOrientation(e.target.value)}
                style={{ width: '100%', padding: '0.6rem', background: '#0f172a', border: '1px solid #334155', color: '#fff', borderRadius: '4px' }}
              >
                <option value="landscape">Landscape (Horizontal)</option>
                <option value="portrait">Portrait (Vertikal)</option>
              </select>
            </div>
            <div style={{ marginBottom: '1rem' }}>
              <label style={{ display: 'block', fontSize: '0.85rem', color: '#94a3b8', marginBottom: '0.3rem' }}>Kelompok Layar (Group)</label>
              <select
                value={screenFormGroupId}
                onChange={(e) => setScreenFormGroupId(e.target.value)}
                style={{ width: '100%', padding: '0.6rem', background: '#0f172a', border: '1px solid #334155', color: '#fff', borderRadius: '4px' }}
              >
                <option value="">— Tidak Masuk Kelompok (Mandiri) —</option>
                {groups.map((g) => (
                  <option key={g.id} value={g.id}>
                    {g.name}
                  </option>
                ))}
              </select>
              <p style={{ fontSize: '0.75rem', color: '#64748b', marginTop: '0.2rem' }}>
                Jika masuk kelompok, layar akan otomatis memutar playlist milik kelompok tersebut.
              </p>
            </div>
            <div style={{ marginBottom: '1.5rem' }}>
              <label style={{ display: 'block', fontSize: '0.85rem', color: '#94a3b8', marginBottom: '0.3rem' }}>Playlist Khusus Layar (Opsional Override)</label>
              <select
                value={screenFormPlaylistId}
                onChange={(e) => setScreenFormPlaylistId(e.target.value)}
                style={{ width: '100%', padding: '0.6rem', background: '#0f172a', border: '1px solid #334155', color: '#fff', borderRadius: '4px' }}
              >
                <option value="">— Ikuti Kelompok / Default —</option>
                {playlists.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
              <p style={{ fontSize: '0.75rem', color: '#64748b', marginTop: '0.2rem' }}>
                Jika diisi, playlist ini akan menimpa playlist kelompok khusus untuk layar ini saja.
              </p>
            </div>
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.5rem' }}>
              <button
                type="button"
                onClick={() => setScreenModalOpen(false)}
                style={{ padding: '0.5rem 1rem', background: '#334155', color: '#fff', border: 'none', borderRadius: '4px', cursor: 'pointer' }}
              >
                Batal
              </button>
              <button
                type="submit"
                style={{ padding: '0.5rem 1rem', background: '#38bdf8', color: '#0f172a', border: 'none', borderRadius: '4px', cursor: 'pointer', fontWeight: 'bold' }}
              >
                Simpan
              </button>
            </div>
          </form>
        </div>
      )}

      {/* MODAL: GROUP CREATE / EDIT */}
      {groupModalOpen && (
        <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.7)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 999 }}>
          <form onSubmit={handleSaveGroup} style={{ background: '#1e293b', padding: '2rem', borderRadius: '8px', width: '440px', border: '1px solid #334155' }}>
            <h3 style={{ marginBottom: '1rem', color: '#38bdf8' }}>{editingGroupId ? 'Ubah Kelompok Layar' : 'Buat Kelompok Layar Baru'}</h3>
            <div style={{ marginBottom: '1rem' }}>
              <label style={{ display: 'block', fontSize: '0.85rem', color: '#94a3b8', marginBottom: '0.3rem' }}>Nama Kelompok</label>
              <input
                type="text"
                placeholder="Contoh: Lobby Gedung A"
                value={groupFormName}
                onChange={(e) => setGroupFormName(e.target.value)}
                style={{ width: '100%', padding: '0.6rem', background: '#0f172a', border: '1px solid #334155', color: '#fff', borderRadius: '4px' }}
              />
            </div>
            <div style={{ marginBottom: '1rem' }}>
              <label style={{ display: 'block', fontSize: '0.85rem', color: '#94a3b8', marginBottom: '0.3rem' }}>Deskripsi</label>
              <textarea
                placeholder="Deskripsi lokasi atau fungsi kelompok layar ini..."
                value={groupFormDescription}
                onChange={(e) => setGroupFormDescription(e.target.value)}
                rows={2}
                style={{ width: '100%', padding: '0.6rem', background: '#0f172a', border: '1px solid #334155', color: '#fff', borderRadius: '4px' }}
              />
            </div>
            <div style={{ marginBottom: '1.5rem' }}>
              <label style={{ display: 'block', fontSize: '0.85rem', color: '#94a3b8', marginBottom: '0.3rem' }}>Tetapkan Playlist untuk Kelompok Ini</label>
              <select
                value={groupFormPlaylistId}
                onChange={(e) => setGroupFormPlaylistId(e.target.value)}
                style={{ width: '100%', padding: '0.6rem', background: '#0f172a', border: '1px solid #334155', color: '#fff', borderRadius: '4px' }}
              >
                <option value="">— Belum Ditentukan (Gunakan Semua Media Default) —</option>
                {playlists.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
              <p style={{ fontSize: '0.75rem', color: '#64748b', marginTop: '0.2rem' }}>
                Semua layar yang tergabung dalam kelompok ini akan seragam memutar playlist ini.
              </p>
            </div>
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.5rem' }}>
              <button
                type="button"
                onClick={() => setGroupModalOpen(false)}
                style={{ padding: '0.5rem 1rem', background: '#334155', color: '#fff', border: 'none', borderRadius: '4px', cursor: 'pointer' }}
              >
                Batal
              </button>
              <button
                type="submit"
                style={{ padding: '0.5rem 1rem', background: '#38bdf8', color: '#0f172a', border: 'none', borderRadius: '4px', cursor: 'pointer', fontWeight: 'bold' }}
              >
                Simpan Kelompok
              </button>
            </div>
          </form>
        </div>
      )}

      {/* MODAL: PLAYLIST CREATE / EDIT */}
      {playlistModalOpen && (
        <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.7)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 999 }}>
          <form onSubmit={handleSavePlaylist} style={{ background: '#1e293b', padding: '2rem', borderRadius: '8px', width: '560px', maxHeight: '85vh', display: 'flex', flexDirection: 'column', border: '1px solid #334155' }}>
            <h3 style={{ marginBottom: '1rem', color: '#38bdf8' }}>{editingPlaylistId ? 'Kelola Konten Playlist' : 'Buat Playlist Baru'}</h3>
            <div style={{ marginBottom: '1rem' }}>
              <label style={{ display: 'block', fontSize: '0.85rem', color: '#94a3b8', marginBottom: '0.3rem' }}>Nama Playlist</label>
              <input
                type="text"
                placeholder="Contoh: Playlist Promo Hari Ini"
                value={playlistFormName}
                onChange={(e) => setPlaylistFormName(e.target.value)}
                style={{ width: '100%', padding: '0.6rem', background: '#0f172a', border: '1px solid #334155', color: '#fff', borderRadius: '4px' }}
              />
            </div>
            <div style={{ marginBottom: '1rem' }}>
              <label style={{ display: 'block', fontSize: '0.85rem', color: '#94a3b8', marginBottom: '0.3rem' }}>Deskripsi</label>
              <input
                type="text"
                placeholder="Keterangan singkat playlist..."
                value={playlistFormDescription}
                onChange={(e) => setPlaylistFormDescription(e.target.value)}
                style={{ width: '100%', padding: '0.6rem', background: '#0f172a', border: '1px solid #334155', color: '#fff', borderRadius: '4px' }}
              />
            </div>

            <div style={{ marginBottom: '1rem', flex: 1, overflowY: 'auto' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.5rem' }}>
                <label style={{ fontSize: '0.85rem', color: '#94a3b8' }}>Daftar Konten Tayang ({playlistFormItems.length} item):</label>
                {mediaList.length > 0 && (
                  <select
                    onChange={(e) => {
                      if (e.target.value) {
                        addMediaToPlaylist(e.target.value);
                        e.target.value = '';
                      }
                    }}
                    style={{ padding: '0.3rem 0.6rem', background: '#0284c7', color: '#fff', border: 'none', borderRadius: '4px', fontSize: '0.8rem', cursor: 'pointer' }}
                  >
                    <option value="">+ Tambah Media ke Playlist...</option>
                    {mediaList.map((m) => (
                      <option key={m.id} value={m.id}>
                        + {m.name} ({m.type})
                      </option>
                    ))}
                  </select>
                )}
              </div>

              {playlistFormItems.length === 0 ? (
                <div style={{ background: '#0f172a', padding: '1.5rem', textAlign: 'center', borderRadius: '4px', color: '#64748b', fontSize: '0.85rem' }}>
                  Playlist masih kosong. Pilih media dari menu dropdown di atas untuk memasukkan video atau gambar.
                </div>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
                  {playlistFormItems.map((item, idx) => {
                    const m = mediaList.find((x) => x.id === item.media_id);
                    return (
                      <div key={item.id} style={{ display: 'flex', alignItems: 'center', gap: '0.75rem', background: '#0f172a', padding: '0.5rem 0.75rem', borderRadius: '4px', border: '1px solid #334155' }}>
                        <span style={{ color: '#38bdf8', fontWeight: 'bold', width: '20px' }}>{idx + 1}.</span>
                        <div style={{ flex: 1 }}>
                          <strong style={{ fontSize: '0.85rem' }}>{m ? m.name : item.media_id}</strong>
                          <div style={{ fontSize: '0.75rem', color: '#94a3b8' }}>Tipe: {m?.type || 'media'}</div>
                        </div>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '0.4rem' }}>
                          <span style={{ fontSize: '0.75rem', color: '#94a3b8' }}>Durasi:</span>
                          <input
                            type="number"
                            min={1}
                            value={item.duration}
                            onChange={(e) => updatePlaylistItemDuration(idx, parseInt(e.target.value) || 10)}
                            style={{ width: '60px', padding: '0.2rem 0.4rem', background: '#1e293b', border: '1px solid #334155', color: '#fff', borderRadius: '4px', textAlign: 'center', fontSize: '0.85rem' }}
                          />
                          <span style={{ fontSize: '0.75rem', color: '#94a3b8' }}>detik</span>
                        </div>
                        <button
                          type="button"
                          onClick={() => removePlaylistItem(idx)}
                          style={{ padding: '0.25rem 0.5rem', background: '#ef4444', color: '#fff', border: 'none', borderRadius: '4px', cursor: 'pointer', fontSize: '0.75rem' }}
                        >
                          ✕
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.5rem', paddingTop: '1rem', borderTop: '1px solid #334155' }}>
              <button
                type="button"
                onClick={() => setPlaylistModalOpen(false)}
                style={{ padding: '0.5rem 1rem', background: '#334155', color: '#fff', border: 'none', borderRadius: '4px', cursor: 'pointer' }}
              >
                Batal
              </button>
              <button
                type="submit"
                style={{ padding: '0.5rem 1rem', background: '#38bdf8', color: '#0f172a', border: 'none', borderRadius: '4px', cursor: 'pointer', fontWeight: 'bold' }}
              >
                Simpan Playlist
              </button>
            </div>
          </form>
        </div>
      )}

      {/* MODAL: PAIRING CODE */}
      {pairingScreenId && (
        <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.7)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 999 }}>
          <form onSubmit={handlePairScreen} style={{ background: '#1e293b', padding: '2rem', borderRadius: '8px', width: '380px', border: '1px solid #334155' }}>
            <h3 style={{ marginBottom: '0.5rem', color: '#38bdf8' }}>Masukkan Kode Pairing Layar</h3>
            <p style={{ fontSize: '0.85rem', color: '#94a3b8', marginBottom: '1.25rem' }}>
              Ketik 6 karakter kode pairing yang tampil di layar Web Player Node:
            </p>
            <input
              type="text"
              maxLength={6}
              placeholder="CONTOH: 51A0F0"
              value={pairingCodeInput}
              onChange={(e) => setPairingCodeInput(e.target.value)}
              style={{ width: '100%', padding: '0.75rem', textTransform: 'uppercase', fontSize: '1.4rem', textAlign: 'center', letterSpacing: '6px', background: '#0f172a', border: '1px solid #334155', color: '#38bdf8', fontWeight: 'bold', borderRadius: '6px', marginBottom: '1.5rem' }}
            />
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.5rem' }}>
              <button
                type="button"
                onClick={() => setPairingScreenId(null)}
                style={{ padding: '0.5rem 1rem', background: '#334155', color: '#fff', border: 'none', borderRadius: '4px', cursor: 'pointer' }}
              >
                Batal
              </button>
              <button
                type="submit"
                style={{ padding: '0.5rem 1rem', background: '#38bdf8', color: '#0f172a', border: 'none', borderRadius: '4px', cursor: 'pointer', fontWeight: 'bold' }}
              >
                Hubungkan Layar Ini
              </button>
            </div>
          </form>
        </div>
      )}

      {/* MODAL SCREENSHOT VIEWER */}
      {screenshotModalOpen && (
        <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.85)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 1000, padding: '1rem' }}>
          <div style={{ background: '#1e293b', border: '1px solid #334155', borderRadius: '8px', maxWidth: '850px', width: '100%', maxHeight: '90vh', display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '1rem 1.25rem', borderBottom: '1px solid #334155' }}>
              <div>
                <h3 style={{ margin: 0, color: '#38bdf8' }}>📸 Tangkapan Layar: {screenshotData.screenName}</h3>
                {screenshotData.capturedAt && (
                  <div style={{ fontSize: '0.8rem', color: '#94a3b8', marginTop: '0.2rem' }}>
                    Diambil: {new Date(screenshotData.capturedAt).toLocaleString('id-ID')}
                  </div>
                )}
              </div>
              <button
                onClick={() => setScreenshotModalOpen(false)}
                style={{ background: 'transparent', border: 'none', color: '#94a3b8', fontSize: '1.4rem', cursor: 'pointer', padding: '0 0.5rem' }}
              >
                ✕
              </button>
            </div>

            <div style={{ padding: '1.25rem', flex: 1, overflowY: 'auto', display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', minHeight: '320px', background: '#090d16' }}>
              {screenshotData.loading ? (
                <div style={{ textAlign: 'center', color: '#94a3b8' }}>
                  <div style={{ width: '40px', height: '40px', border: '3px solid #38bdf8', borderTopColor: 'transparent', borderRadius: '50%', animation: 'spin 1s linear infinite', margin: '0 auto 1rem auto' }}></div>
                  <p style={{ color: '#38bdf8', fontWeight: 'bold' }}>Menghubungi Layar & Mengambil Tangkapan Layar...</p>
                  <p style={{ fontSize: '0.85rem', color: '#64748b' }}>Mohon tunggu sejenak</p>
                </div>
              ) : screenshotData.imageUrl ? (
                <div style={{ width: '100%', textAlign: 'center' }}>
                  {screenshotData.error && (
                    <div style={{ background: 'rgba(234, 179, 8, 0.1)', color: '#facc15', border: '1px solid #ca8a04', padding: '0.5rem', borderRadius: '4px', fontSize: '0.85rem', marginBottom: '0.75rem' }}>
                      {screenshotData.error}
                    </div>
                  )}
                  <img
                    src={screenshotData.imageUrl}
                    alt="Tangkapan Layar"
                    style={{ maxWidth: '100%', maxHeight: '60vh', borderRadius: '4px', border: '1px solid #334155', boxShadow: '0 4px 12px rgba(0,0,0,0.5)' }}
                  />
                </div>
              ) : (
                <div style={{ textAlign: 'center', padding: '2rem', color: '#f87171' }}>
                  <div style={{ fontSize: '2rem', marginBottom: '0.5rem' }}>⚠️</div>
                  <p>{screenshotData.error || 'Tidak ada data gambar tangkapan layar.'}</p>
                </div>
              )}
            </div>

            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.75rem', padding: '1rem 1.25rem', borderTop: '1px solid #334155', background: '#1e293b' }}>
              {screenshotData.imageUrl && (
                <a
                  href={screenshotData.imageUrl}
                  download={`screenshot-${screenshotData.screenName}-${Date.now()}.jpg`}
                  style={{ textDecoration: 'none', padding: '0.5rem 1rem', background: '#0284c7', color: '#fff', borderRadius: '4px', fontSize: '0.85rem', fontWeight: 'bold' }}
                >
                  💾 Unduh Gambar
                </a>
              )}
              <button
                onClick={() => setScreenshotModalOpen(false)}
                style={{ padding: '0.5rem 1rem', background: '#334155', color: '#fff', border: 'none', borderRadius: '4px', cursor: 'pointer', fontSize: '0.85rem' }}
              >
                Tutup
              </button>
            </div>
          </div>
        </div>
      )}

      {/* MODAL: PROFIL SAYA & GANTI KATA SANDI */}
      {profileModalOpen && (
        <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.7)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 1000, padding: '1rem' }}>
          <form onSubmit={handleSaveProfile} style={{ background: '#1e293b', border: '1px solid #334155', borderRadius: '8px', width: '480px', maxWidth: '100%', padding: '2rem' }}>
            <h3 style={{ margin: '0 0 0.5rem 0', color: '#38bdf8' }}>👤 Profil Saya & Ubah Kata Sandi</h3>
            <p style={{ fontSize: '0.85rem', color: '#94a3b8', marginBottom: '1.25rem' }}>
              Perbarui identitas profil Anda atau ubah kata sandi akun secara mandiri.
            </p>

            {profileError && (
              <div style={{ color: '#ef4444', background: 'rgba(239,68,68,0.1)', border: '1px solid rgba(239,68,68,0.3)', padding: '0.6rem', borderRadius: '4px', fontSize: '0.85rem', marginBottom: '1rem' }}>
                {profileError}
              </div>
            )}
            {profileSuccess && (
              <div style={{ color: '#22c55e', background: 'rgba(34,197,94,0.1)', border: '1px solid rgba(34,197,94,0.3)', padding: '0.6rem', borderRadius: '4px', fontSize: '0.85rem', marginBottom: '1rem' }}>
                {profileSuccess}
              </div>
            )}

            <div style={{ marginBottom: '0.85rem' }}>
              <label style={{ display: 'block', fontSize: '0.8rem', color: '#94a3b8', marginBottom: '0.3rem' }}>Nama Lengkap / Panggilan</label>
              <input
                type="text"
                value={profileName}
                onChange={(e) => setProfileName(e.target.value)}
                style={{ width: '100%', padding: '0.6rem', background: '#0f172a', border: '1px solid #334155', color: '#fff', borderRadius: '4px' }}
              />
            </div>

            <div style={{ marginBottom: '0.85rem' }}>
              <label style={{ display: 'block', fontSize: '0.8rem', color: '#94a3b8', marginBottom: '0.3rem' }}>Alamat Email</label>
              <input
                type="email"
                placeholder="nama@perusahaan.com"
                value={profileEmail}
                onChange={(e) => setProfileEmail(e.target.value)}
                style={{ width: '100%', padding: '0.6rem', background: '#0f172a', border: '1px solid #334155', color: '#fff', borderRadius: '4px' }}
              />
            </div>

            <div style={{ marginBottom: '1.25rem' }}>
              <label style={{ display: 'block', fontSize: '0.8rem', color: '#94a3b8', marginBottom: '0.3rem' }}>Username Akun</label>
              <input
                type="text"
                value={profileUsername}
                onChange={(e) => setProfileUsername(e.target.value)}
                style={{ width: '100%', padding: '0.6rem', background: '#0f172a', border: '1px solid #334155', color: '#fff', borderRadius: '4px' }}
              />
            </div>

            <div style={{ background: '#0f172a', border: '1px solid #334155', borderRadius: '6px', padding: '1rem', marginBottom: '1.5rem' }}>
              <div style={{ fontSize: '0.85rem', fontWeight: 600, color: '#38bdf8', marginBottom: '0.75rem' }}>
                🔑 Ganti Kata Sandi (Kosongkan jika tidak ingin mengubah)
              </div>
              <div style={{ marginBottom: '0.75rem' }}>
                <label style={{ display: 'block', fontSize: '0.75rem', color: '#94a3b8', marginBottom: '0.25rem' }}>Kata Sandi Saat Ini</label>
                <input
                  type="password"
                  placeholder="Diperlukan jika ingin ganti password"
                  value={profileCurrentPassword}
                  onChange={(e) => setProfileCurrentPassword(e.target.value)}
                  style={{ width: '100%', padding: '0.55rem', background: '#1e293b', border: '1px solid #334155', color: '#fff', borderRadius: '4px' }}
                />
              </div>
              <div style={{ marginBottom: '0.75rem' }}>
                <label style={{ display: 'block', fontSize: '0.75rem', color: '#94a3b8', marginBottom: '0.25rem' }}>Kata Sandi Baru</label>
                <input
                  type="password"
                  placeholder="Minimal 6 karakter"
                  value={profileNewPassword}
                  onChange={(e) => setProfileNewPassword(e.target.value)}
                  style={{ width: '100%', padding: '0.55rem', background: '#1e293b', border: '1px solid #334155', color: '#fff', borderRadius: '4px' }}
                />
              </div>
              <div>
                <label style={{ display: 'block', fontSize: '0.75rem', color: '#94a3b8', marginBottom: '0.25rem' }}>Konfirmasi Kata Sandi Baru</label>
                <input
                  type="password"
                  placeholder="Ulangi kata sandi baru"
                  value={profileConfirmPassword}
                  onChange={(e) => setProfileConfirmPassword(e.target.value)}
                  style={{ width: '100%', padding: '0.55rem', background: '#1e293b', border: '1px solid #334155', color: '#fff', borderRadius: '4px' }}
                />
              </div>
            </div>

            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.5rem' }}>
              <button
                type="button"
                onClick={() => setProfileModalOpen(false)}
                style={{ padding: '0.5rem 1rem', background: '#334155', color: '#fff', border: 'none', borderRadius: '4px', cursor: 'pointer' }}
              >
                Batal
              </button>
              <button
                type="submit"
                style={{ padding: '0.5rem 1.25rem', background: '#38bdf8', color: '#0f172a', border: 'none', borderRadius: '4px', cursor: 'pointer', fontWeight: 'bold' }}
              >
                Simpan Profil
              </button>
            </div>
          </form>
        </div>
      )}

      {/* MODAL: ADMIN TAMBAH / UBAH PENGGUNA */}
      {userModalOpen && (
        <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.7)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 1000, padding: '1rem' }}>
          <form onSubmit={handleSaveUser} style={{ background: '#1e293b', border: '1px solid #334155', borderRadius: '8px', width: '460px', maxWidth: '100%', padding: '2rem' }}>
            <h3 style={{ margin: '0 0 0.5rem 0', color: '#38bdf8' }}>
              {editingUserId ? '✏️ Ubah Data Pengguna' : '➕ Tambah Pengguna Baru'}
            </h3>
            <p style={{ fontSize: '0.85rem', color: '#94a3b8', marginBottom: '1.25rem' }}>
              {editingUserId ? 'Perbarui peran atau data akun pengguna.' : 'Buat akun pengguna baru dengan peran Admin atau Kontributor.'}
            </p>

            {userModalError && (
              <div style={{ color: '#ef4444', background: 'rgba(239,68,68,0.1)', border: '1px solid rgba(239,68,68,0.3)', padding: '0.6rem', borderRadius: '4px', fontSize: '0.85rem', marginBottom: '1rem' }}>
                {userModalError}
              </div>
            )}

            <div style={{ marginBottom: '0.85rem' }}>
              <label style={{ display: 'block', fontSize: '0.8rem', color: '#94a3b8', marginBottom: '0.3rem' }}>Nama Lengkap</label>
              <input
                type="text"
                placeholder="Contoh: Ahmad Fauzi"
                value={userFormName}
                onChange={(e) => setUserFormName(e.target.value)}
                style={{ width: '100%', padding: '0.6rem', background: '#0f172a', border: '1px solid #334155', color: '#fff', borderRadius: '4px' }}
              />
            </div>

            <div style={{ marginBottom: '0.85rem' }}>
              <label style={{ display: 'block', fontSize: '0.8rem', color: '#94a3b8', marginBottom: '0.3rem' }}>Email</label>
              <input
                type="email"
                placeholder="nama@domain.com"
                value={userFormEmail}
                onChange={(e) => setUserFormEmail(e.target.value)}
                style={{ width: '100%', padding: '0.6rem', background: '#0f172a', border: '1px solid #334155', color: '#fff', borderRadius: '4px' }}
              />
            </div>

            <div style={{ marginBottom: '0.85rem' }}>
              <label style={{ display: 'block', fontSize: '0.8rem', color: '#94a3b8', marginBottom: '0.3rem' }}>Username *</label>
              <input
                type="text"
                placeholder="username_login"
                value={userFormUsername}
                onChange={(e) => setUserFormUsername(e.target.value)}
                style={{ width: '100%', padding: '0.6rem', background: '#0f172a', border: '1px solid #334155', color: '#fff', borderRadius: '4px' }}
              />
            </div>

            {!editingUserId && (
              <div style={{ marginBottom: '0.85rem' }}>
                <label style={{ display: 'block', fontSize: '0.8rem', color: '#94a3b8', marginBottom: '0.3rem' }}>Kata Sandi Awal *</label>
                <input
                  type="password"
                  placeholder="Minimal 6 karakter"
                  value={userFormPassword}
                  onChange={(e) => setUserFormPassword(e.target.value)}
                  style={{ width: '100%', padding: '0.6rem', background: '#0f172a', border: '1px solid #334155', color: '#fff', borderRadius: '4px' }}
                />
              </div>
            )}

            <div style={{ marginBottom: '1.5rem' }}>
              <label style={{ display: 'block', fontSize: '0.8rem', color: '#94a3b8', marginBottom: '0.3rem' }}>Peran (Role) Pengguna *</label>
              <select
                value={userFormRole}
                onChange={(e) => setUserFormRole(e.target.value as any)}
                style={{ width: '100%', padding: '0.6rem', background: '#0f172a', border: '1px solid #334155', color: '#fff', borderRadius: '4px' }}
              >
                <option value="contributor">Kontributor (Mengelola Konten & Media)</option>
                <option value="admin">Administrator (Akses Penuh & Manajemen Pengguna)</option>
              </select>
            </div>

            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.5rem' }}>
              <button
                type="button"
                onClick={() => setUserModalOpen(false)}
                style={{ padding: '0.5rem 1rem', background: '#334155', color: '#fff', border: 'none', borderRadius: '4px', cursor: 'pointer' }}
              >
                Batal
              </button>
              <button
                type="submit"
                style={{ padding: '0.5rem 1.25rem', background: '#38bdf8', color: '#0f172a', border: 'none', borderRadius: '4px', cursor: 'pointer', fontWeight: 'bold' }}
              >
                {editingUserId ? 'Simpan Perubahan' : 'Buat Pengguna'}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* MODAL: ADMIN RESET PASSWORD */}
      {resetModalOpen && resetTargetUser && (
        <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.7)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 1000, padding: '1rem' }}>
          <form onSubmit={handleResetPasswordSubmit} style={{ background: '#1e293b', border: '1px solid #334155', borderRadius: '8px', width: '420px', maxWidth: '100%', padding: '2rem' }}>
            <h3 style={{ margin: '0 0 0.5rem 0', color: '#f59e0b' }}>🔑 Reset Kata Sandi Pengguna</h3>
            <p style={{ fontSize: '0.85rem', color: '#94a3b8', marginBottom: '1.25rem' }}>
              Tetapkan kata sandi baru untuk akun <strong style={{ color: '#fff' }}>@{resetTargetUser.username}</strong> ({resetTargetUser.name || resetTargetUser.username}).
            </p>

            {resetModalError && (
              <div style={{ color: '#ef4444', background: 'rgba(239,68,68,0.1)', border: '1px solid rgba(239,68,68,0.3)', padding: '0.6rem', borderRadius: '4px', fontSize: '0.85rem', marginBottom: '1rem' }}>
                {resetModalError}
              </div>
            )}

            <div style={{ marginBottom: '1.5rem' }}>
              <label style={{ display: 'block', fontSize: '0.8rem', color: '#94a3b8', marginBottom: '0.3rem' }}>Kata Sandi Baru *</label>
              <input
                type="password"
                placeholder="Minimal 6 karakter"
                value={resetNewPassword}
                onChange={(e) => setResetNewPassword(e.target.value)}
                style={{ width: '100%', padding: '0.65rem', background: '#0f172a', border: '1px solid #334155', color: '#fff', borderRadius: '4px' }}
              />
            </div>

            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.5rem' }}>
              <button
                type="button"
                onClick={() => setResetModalOpen(false)}
                style={{ padding: '0.5rem 1rem', background: '#334155', color: '#fff', border: 'none', borderRadius: '4px', cursor: 'pointer' }}
              >
                Batal
              </button>
              <button
                type="submit"
                style={{ padding: '0.5rem 1.25rem', background: '#f59e0b', color: '#0f172a', border: 'none', borderRadius: '4px', cursor: 'pointer', fontWeight: 'bold' }}
              >
                Reset Kata Sandi
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
