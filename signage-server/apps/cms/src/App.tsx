import React, { useState, useEffect } from 'react';
import { apiFetch } from './api/client.ts';

interface User {
  id: string;
  username: string;
  role: string;
  totp_enabled: boolean;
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
  const [tab, setTab] = useState<'screens' | 'groups' | 'playlists' | 'media' | 'audit' | 'settings'>('screens');

  // Login form state
  const [username, setUsername] = useState('admin');
  const [password, setPassword] = useState('Admin123456!');
  const [loginError, setLoginError] = useState('');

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

  async function checkAuth() {
    try {
      const data = await apiFetch('/api/v1/auth/me');
      if (data && data.user) {
        setCurrentUser(data.user);
        loadDashboardData();
      } else {
        setCurrentUser(null);
      }
    } catch {
      setCurrentUser(null);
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

  async function handleLogin(e: React.FormEvent) {
    e.preventDefault();
    setLoginError('');
    try {
      const res = await apiFetch('/api/v1/auth/login', {
        method: 'POST',
        body: JSON.stringify({ username, password })
      });
      setCurrentUser(res.user);
      loadDashboardData();
    } catch (err: any) {
      setLoginError(err.message || 'Gagal masuk');
    }
  }

  async function handleLogout() {
    try {
      await apiFetch('/api/v1/auth/logout', { method: 'POST' });
    } catch (e) {
      console.warn('Logout notification error:', e);
    } finally {
      setCurrentUser(null);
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
      <div style={{ display: 'flex', justifyContent: 'center', alignItems: 'center', minHeight: '100vh', background: '#0f172a' }}>
        <form onSubmit={handleLogin} style={{ background: '#1e293b', padding: '2.5rem', borderRadius: '8px', width: '380px', border: '1px solid #334155' }}>
          <h2 style={{ marginBottom: '1.5rem', color: '#38bdf8', textAlign: 'center' }}>CMS Digital Signage</h2>
          {loginError && <div style={{ color: '#ef4444', marginBottom: '1rem', fontSize: '0.9rem', background: 'rgba(239,68,68,0.1)', padding: '0.5rem', borderRadius: '4px' }}>{loginError}</div>}
          <div style={{ marginBottom: '1rem' }}>
            <label style={{ display: 'block', marginBottom: '0.4rem', fontSize: '0.85rem', color: '#94a3b8' }}>Username</label>
            <input
              type="text"
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              style={{ width: '100%', padding: '0.6rem', background: '#0f172a', border: '1px solid #334155', color: '#fff', borderRadius: '4px' }}
            />
          </div>
          <div style={{ marginBottom: '1.5rem' }}>
            <label style={{ display: 'block', marginBottom: '0.4rem', fontSize: '0.85rem', color: '#94a3b8' }}>Kata Sandi</label>
            <input
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              style={{ width: '100%', padding: '0.6rem', background: '#0f172a', border: '1px solid #334155', color: '#fff', borderRadius: '4px' }}
            />
          </div>
          <button
            type="submit"
            style={{ width: '100%', padding: '0.75rem', background: '#38bdf8', color: '#0f172a', border: 'none', borderRadius: '4px', fontWeight: 'bold', cursor: 'pointer' }}
          >
            Masuk
          </button>
          <div style={{ marginTop: '1rem', padding: '0.6rem', background: '#0f172a', borderRadius: '4px', border: '1px solid #334155', textAlign: 'center', fontSize: '0.8rem', color: '#94a3b8' }}>
            Kredensial bawaan:<br />
            Username: <strong style={{ color: '#38bdf8' }}>admin</strong> | Password: <strong style={{ color: '#38bdf8' }}>Admin123456!</strong>
          </div>
        </form>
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
      <aside style={{ width: '250px', background: '#1e293b', borderRight: '1px solid #334155', padding: '1.5rem 1rem', display: 'flex', flexDirection: 'column' }}>
        <h3 style={{ color: '#38bdf8', marginBottom: '1.5rem', paddingLeft: '0.5rem' }}>📺 Signage Admin</h3>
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
          <div style={{ fontSize: '0.85rem', color: '#94a3b8', marginBottom: '0.6rem', paddingLeft: '0.5rem' }}>
            Masuk sebagai: <strong>{currentUser.username}</strong>
          </div>
          <button
            onClick={handleLogout}
            style={{ width: '100%', padding: '0.6rem', background: '#dc2626', color: '#fff', border: 'none', borderRadius: '6px', cursor: 'pointer', fontWeight: 'bold' }}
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
    </div>
  );
}
