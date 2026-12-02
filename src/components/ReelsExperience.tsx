'use client';

import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useRouter } from 'next/navigation';
import './reels.css';

type Reel = {
  id: string;
  video_url: string;
  thumbnail_url?: string;
  title: string;
  description?: string;
  author_name?: string;
  poster_role?: string;
  author_user_id?: string;
  vendor_id?: string;
  profile_id?: string;
  author_posts?: number;
  likes_count?: number;
  comments_count?: number;
  shares_count?: number;
  views_count?: number;
  liked_by_me?: boolean | number;
  saved_by_me?: boolean | number;
  saves_count?: number;
};

function guestHeaders(): HeadersInit {
  const headers: Record<string, string> = {};
  try {
    let id = localStorage.getItem('wwm_guest_id');
    if (!id) {
      id = crypto.randomUUID();
      localStorage.setItem('wwm_guest_id', id);
    }
    headers['x-wwm-guest-id'] = id;
  } catch {
    /* private mode */
  }
  return headers;
}

function playableSrc(url?: string) {
  const u = String(url || '').trim();
  if (!u || u.startsWith('data:')) return '';
  if (u.startsWith('/') || u.startsWith('http://') || u.startsWith('https://') || u.startsWith('blob:')) return u;
  return '';
}

function fmt(n?: number) {
  const v = Number(n || 0);
  if (v >= 1000000) return `${(v / 1000000).toFixed(1).replace(/\.0$/, '')}M`;
  if (v >= 1000) return `${(v / 1000).toFixed(1).replace(/\.0$/, '')}K`;
  return String(v);
}

function IconHeart({ filled }: { filled: boolean }) {
  return (
    <svg viewBox="0 0 24 24" className={`ig-ico ${filled ? 'is-liked' : ''}`}>
      <path
        d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z"
        fill={filled ? '#ff2d55' : 'none'}
        stroke={filled ? '#ff2d55' : '#fff'}
        strokeWidth="1.8"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function IconComment() {
  return (
    <svg viewBox="0 0 24 24" className="ig-ico">
      <path
        d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z"
        fill="none"
        stroke="#fff"
        strokeWidth="1.8"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function IconShare() {
  return (
    <svg viewBox="0 0 24 24" className="ig-ico">
      <path d="M22 2 11 13" fill="none" stroke="#fff" strokeWidth="1.8" strokeLinecap="round" />
      <path d="M22 2 15 22l-4-9-9-4 20-7z" fill="none" stroke="#fff" strokeWidth="1.8" strokeLinejoin="round" />
    </svg>
  );
}

function IconMute({ muted }: { muted: boolean }) {
  return muted ? (
    <svg viewBox="0 0 24 24" className="ig-ico">
      <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5" fill="none" stroke="#fff" strokeWidth="1.8" strokeLinejoin="round" />
      <line x1="23" y1="9" x2="17" y2="15" stroke="#fff" strokeWidth="1.8" strokeLinecap="round" />
      <line x1="17" y1="9" x2="23" y2="15" stroke="#fff" strokeWidth="1.8" strokeLinecap="round" />
    </svg>
  ) : (
    <svg viewBox="0 0 24 24" className="ig-ico">
      <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5" fill="none" stroke="#fff" strokeWidth="1.8" strokeLinejoin="round" />
      <path d="M19.07 4.93a10 10 0 0 1 0 14.14M15.54 8.46a5 5 0 0 1 0 7.07" fill="none" stroke="#fff" strokeWidth="1.8" strokeLinecap="round" />
    </svg>
  );
}

function IconSave({ filled }: { filled: boolean }) {
  return (
    <svg viewBox="0 0 24 24" className="ig-ico">
      <path
        d="M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z"
        fill={filled ? '#fff' : 'none'}
        stroke="#fff"
        strokeWidth="1.8"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function IconCameraPlus() {
  return (
    <svg viewBox="0 0 24 24" className="ig-plus-ico">
      <path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z" fill="none" stroke="#fff" strokeWidth="1.8" strokeLinejoin="round" />
      <circle cx="12" cy="13" r="4" fill="none" stroke="#fff" strokeWidth="1.8" />
      <circle cx="18.5" cy="7.2" r="3.4" fill="#ff2d55" stroke="#fff" strokeWidth="1.4" />
      <path d="M18.5 5.7v3M17 7.2h3" stroke="#fff" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
  );
}

function IconTrash() {
  return (
    <svg viewBox="0 0 24 24" className="ig-ico">
      <polyline points="3 6 5 6 21 6" fill="none" stroke="#fff" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" fill="none" stroke="#fff" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

export default function ReelsExperience({
  showComposer = true,
}: {
  showComposer?: boolean;
  title?: string;
}) {
  const [reels, setReels] = useState<Reel[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [muted, setMuted] = useState(true);
  const [currentUser, setCurrentUser] = useState<{ id?: string; role?: string; vendor_id?: string } | null>(null);
  const [composeOpen, setComposeOpen] = useState(false);
  const [commentReel, setCommentReel] = useState<Reel | null>(null);
  const [comments, setComments] = useState<any[]>([]);
  const [commentText, setCommentText] = useState('');
  const [caption, setCaption] = useState('');
  const [videoFile, setVideoFile] = useState<File | null>(null);
  const [videoPreview, setVideoPreview] = useState('');
  const [posting, setPosting] = useState(false);
  const [uploadPct, setUploadPct] = useState(0);
  const [activeIndex, setActiveIndex] = useState(0);
  const [authorFilter, setAuthorFilter] = useState('');
  const [toast, setToast] = useState('');
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const videoRefs = useRef<(HTMLVideoElement | null)[]>([]);
  const feedRef = useRef<HTMLDivElement | null>(null);
  const mutedRef = useRef(muted);
  const router = useRouter();

  const showToast = (line: string) => {
    setToast(line);
    if (toastTimer.current) clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToast(''), 2800);
  };

  const requireSession = async () => {
    try {
      const res = await fetch('/api/auth/me', { credentials: 'include' });
      const data = await res.json();
      if (data.authenticated && data.user?.id) {
        setCurrentUser(data.user);
        return true;
      }
      return false;
    } catch {
      return false;
    }
  };

  const load = async (author?: string) => {
    setLoading(true);
    try {
      const who = author ?? authorFilter;
      const qs = who ? `&user=${encodeURIComponent(who)}` : '';
      const res = await fetch(`/api/reels?bundle=1${qs}`, {
        credentials: 'include',
        headers: guestHeaders(),
      });
      const data = await res.json();
      setReels((data.data || data.reels || []).filter((r: Reel) => playableSrc(r.video_url)));
      setError('');
    } catch (err: any) {
      setError(err.message || 'Could not load reels');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    const who = new URLSearchParams(window.location.search).get('user') || '';
    setAuthorFilter(who);
    load(who);
    fetch('/api/auth/me', { credentials: 'include' })
      .then((r) => r.json())
      .then((d) => {
        if (d?.authenticated && d?.user) setCurrentUser(d.user);
      })
      .catch(() => {});
    return () => {
      if (toastTimer.current) clearTimeout(toastTimer.current);
    };
  }, []);

  useEffect(() => {
    mutedRef.current = muted;
    videoRefs.current.forEach((v) => {
      if (v) v.muted = muted;
    });
  }, [muted]);

  useEffect(() => {
    const observer = new IntersectionObserver(
      (entries) => {
        entries.forEach((entry) => {
          const video = entry.target as HTMLVideoElement;
          const idx = Number(video.dataset.index ?? -1);
          if (entry.isIntersecting) {
            if (idx >= 0) setActiveIndex(idx);
            if (!video.currentSrc && !video.src) return;
            video.muted = mutedRef.current;
            video.play().catch(() => {});
          } else {
            video.pause();
          }
        });
      },
      { threshold: 0.65 }
    );
    videoRefs.current.forEach((v) => v && observer.observe(v));
    return () => observer.disconnect();
  }, [reels]);

  useEffect(() => {
    videoRefs.current.forEach((video, idx) => {
      if (!video) return;
      if (idx === activeIndex) {
        if (!video.currentSrc && !video.src) return;
        video.muted = mutedRef.current;
        video.play().catch(() => {});
      } else {
        video.pause();
      }
    });
  }, [activeIndex, reels]);

  const pickVideo = (file?: File) => {
    if (!file) return;
    if (!file.type.startsWith('video/') && !/\.(mp4|webm|mov|m4v)$/i.test(file.name || '')) {
      setError('Choose an MP4, WebM, or MOV video file.');
      return;
    }
    if (file.size > 60 * 1024 * 1024) {
      setError('Video must be 60 MB or smaller.');
      return;
    }
    if (videoPreview) URL.revokeObjectURL(videoPreview);
    setVideoFile(file);
    setVideoPreview(URL.createObjectURL(file));
    setError('');
  };

  const postReel = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!videoFile) {
      setError('Upload a video from your camera or gallery.');
      return;
    }
    setPosting(true);
    setUploadPct(8);
    setError('');
    let fakeTimer: ReturnType<typeof setInterval> | null = null;
    try {
      const form = new FormData();
      form.append('file', videoFile);
      form.append('title', caption);
      form.append('caption', caption);
      form.append('description', caption);
      fakeTimer = setInterval(() => {
        setUploadPct((p) => (p >= 90 ? p : Math.min(90, p + 3)));
      }, 180);
      const { status, data } = await new Promise<{ status: number; data: any }>((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        xhr.open('POST', '/api/reels');
        xhr.withCredentials = true;
        xhr.upload.onprogress = (ev) => {
          if (!ev.lengthComputable || ev.total <= 0) return;
          if (fakeTimer) {
            clearInterval(fakeTimer);
            fakeTimer = null;
          }
          const pct = Math.max(8, Math.min(95, Math.round((ev.loaded / ev.total) * 100)));
          setUploadPct(pct);
        };
        xhr.onload = () => {
          setUploadPct(100);
          let parsed: any = {};
          try {
            parsed = JSON.parse(xhr.responseText || '{}');
          } catch {
            parsed = {};
          }
          resolve({ status: xhr.status, data: parsed });
        };
        xhr.onerror = () => reject(new Error('Upload failed. Check your connection.'));
        xhr.send(form);
      });
      if (status === 401) {
        router.push('/login?next=/reels');
        throw new Error(data.message || 'Sign in to post a reel');
      }
      if (status === 413 || status === 500) {
        throw new Error(data.message || (status === 413 ? 'Video too large for upload. Use a smaller clip.' : 'Could not post reel'));
      }
      if (status >= 400 || !data.success) throw new Error(data.message || 'Could not post');
      setComposeOpen(false);
      setCaption('');
      setVideoFile(null);
      if (videoPreview) URL.revokeObjectURL(videoPreview);
      setVideoPreview('');
      showToast('Video post ho gayi');
      const posted = data.reel || data.data;
      if (posted?.id) {
        setReels((prev) => [{ ...posted, saved_by_me: 1, saves_count: posted.saves_count || 1 }, ...prev.filter((r) => r.id !== posted.id)]);
        setActiveIndex(0);
      } else {
        await load();
      }
    } catch (err: any) {
      setError(err.message);
    } finally {
      if (fakeTimer) clearInterval(fakeTimer);
      setUploadPct(100);
      await new Promise((r) => setTimeout(r, 350));
      setPosting(false);
      setUploadPct(0);
    }
  };

  const toggleLike = async (reel: Reel) => {
    const wasLiked = Boolean(reel.liked_by_me);
    const nextLiked = !wasLiked;
    const nextCount = Math.max(0, Number(reel.likes_count || 0) + (nextLiked ? 1 : -1));
    setReels((prev) =>
      prev.map((r) => (r.id === reel.id ? { ...r, liked_by_me: nextLiked, likes_count: nextCount } : r))
    );
    try {
      const res = await fetch(`/api/reels/${encodeURIComponent(reel.id)}/like`, {
        method: 'POST',
        credentials: 'include',
        headers: guestHeaders(),
      });
      const data = await res.json();
      if (data.success) {
        setReels((prev) =>
          prev.map((r) =>
            r.id === reel.id ? { ...r, liked_by_me: data.liked, likes_count: Number(data.likes_count || 0) } : r
          )
        );
      } else {
        setReels((prev) =>
          prev.map((r) =>
            r.id === reel.id ? { ...r, liked_by_me: wasLiked, likes_count: reel.likes_count } : r
          )
        );
        if (res.status === 401) setError('Sign in to like reels.');
        else setError(data.message || 'Could not save like.');
      }
    } catch {
      setReels((prev) =>
        prev.map((r) => (r.id === reel.id ? { ...r, liked_by_me: wasLiked, likes_count: reel.likes_count } : r))
      );
      setError('Could not save like.');
    }
  };

  const toggleSave = async (reel: Reel) => {
    const res = await fetch(`/api/reels/${reel.id}/save`, { method: 'POST', credentials: 'include' });
    const data = await res.json();
    if (data.success) {
      setReels((prev) =>
        prev.map((r) =>
          r.id === reel.id ? { ...r, saved_by_me: data.saved, saves_count: data.saves_count } : r
        )
      );
    } else if (res.status === 401) {
      setError('Sign in to save reels.');
    }
  };

  const openComments = async (reel: Reel) => {
    setCommentReel(reel);
    const res = await fetch(`/api/reels/${reel.id}/comments`, { credentials: 'include' });
    const data = await res.json();
    setComments(data.data || []);
  };

  const sendComment = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!commentReel || !commentText.trim()) return;
    const res = await fetch(`/api/reels/${commentReel.id}/comments`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ body: commentText }),
    });
    const data = await res.json();
    if (data.success) {
      setComments((prev) => [data.comment, ...prev]);
      setCommentText('');
      setReels((prev) =>
        prev.map((r) =>
          r.id === commentReel.id ? { ...r, comments_count: Number(r.comments_count || 0) + 1 } : r
        )
      );
    } else {
      setError(data.message || 'Sign in to comment.');
    }
  };

  const shareReel = async (reel: Reel) => {
    const url = `${window.location.origin}/reels?id=${reel.id}`;
    try {
      if (navigator.share) await navigator.share({ title: reel.title, url });
      else await navigator.clipboard.writeText(url);
    } catch {
      await navigator.clipboard.writeText(url);
    }
    const res = await fetch(`/api/reels/${reel.id}/share`, { method: 'POST', credentials: 'include' });
    const data = await res.json();
    if (data.success) {
      setReels((prev) => prev.map((r) => (r.id === reel.id ? { ...r, shares_count: data.shares_count } : r)));
    }
  };

  const deleteReel = async (reel: Reel) => {
    try {
      const res = await fetch(`/api/reels/${encodeURIComponent(reel.id)}`, {
        method: 'DELETE',
        credentials: 'include',
      });
      const data = await res.json();
      if (!res.ok || !data.success) {
        setError(data.message || 'Could not delete reel');
        return;
      }
      setReels((prev) => prev.filter((r) => r.id !== reel.id));
      showToast('Reel deleted');
    } catch (err: any) {
      setError(err.message || 'Could not delete reel');
    }
  };

  const openAuthor = (reel: Reel) => {
    const pid = String(reel.profile_id || reel.author_user_id || reel.vendor_id || '').trim();
    if (!pid) return;
    router.push(`/reels?user=${encodeURIComponent(pid)}`);
    setAuthorFilter(pid);
    load(pid);
  };

  const openComposer = async () => {
    const ok = await requireSession();
    if (!ok) {
      showToast('Sign in to post a reel');
      router.push('/login?next=/reels');
      return;
    }
    setComposeOpen(true);
  };
  const plus = showComposer ? (
    <button type="button" className="ig-plus" aria-label="Add reel" onClick={openComposer}>
      <IconCameraPlus />
    </button>
  ) : null;

  return (
    <div className="ig-reels">
      {toast && (
        <div className="ig-toast" role="status">
          {toast}
        </div>
      )}
      {authorFilter && (
        <div className="ig-author-bar">
          <button type="button" onClick={() => { setAuthorFilter(''); router.push('/reels'); load(''); }}>
            ← All reels
          </button>
          <span>This profile’s reels</span>
        </div>
      )}

      {error && <div className="ig-banner">{error}</div>}

      {loading ? (
        <div className="ig-empty ig-empty-stage">
          {plus}
          <p>Loading reels…</p>
        </div>
      ) : reels.length === 0 ? (
        <div className="ig-empty ig-empty-stage">
          {plus}
          <p>Tap + to post a reel</p>
        </div>
      ) : (
        <div
          className="ig-feed"
          ref={feedRef}
          onScroll={(e) => {
            const el = e.currentTarget;
            const h = el.clientHeight || 1;
            const next = Math.round(el.scrollTop / h);
            if (next !== activeIndex) setActiveIndex(next);
          }}
        >
          {reels.map((reel, index) => {
            const nearby = index >= activeIndex - 1 && index <= activeIndex + 2;
            const liked = Boolean(reel.liked_by_me);
            const saved = Boolean(reel.saved_by_me);
            const src = playableSrc(reel.video_url);
            const isAdmin = currentUser?.role === 'SUPER_ADMIN' || currentUser?.role === 'ADMIN';
            const canDelete = Boolean(
              currentUser &&
                (isAdmin ||
                  (reel.author_user_id && reel.author_user_id === currentUser.id) ||
                  (reel.vendor_id && currentUser.vendor_id && reel.vendor_id === currentUser.vendor_id))
            );
            return (
              <article key={reel.id} className="ig-slide">
                {nearby && src ? (
                  <video
                    ref={(el) => {
                      videoRefs.current[index] = el;
                    }}
                    data-index={index}
                    src={src}
                    poster={playableSrc(reel.thumbnail_url) || undefined}
                    autoPlay={index === activeIndex}
                    loop
                    playsInline
                    muted={muted}
                    preload={index === activeIndex || index === activeIndex + 1 ? 'auto' : 'metadata'}
                    onCanPlay={(e) => {
                      if (index === activeIndex && e.currentTarget.paused) {
                        e.currentTarget.muted = mutedRef.current;
                        e.currentTarget.play().catch(() => {});
                      }
                    }}
                    onError={(e) => {
                      const v = e.currentTarget;
                      v.removeAttribute('src');
                      v.load();
                    }}
                    onDoubleClick={() => toggleLike(reel)}
                    onClick={(e) => {
                      const v = e.currentTarget;
                      if (!v.currentSrc) return;
                      if (v.paused) v.play().catch(() => {});
                      else v.pause();
                    }}
                  />
                ) : (
                  <div className="ig-slide-placeholder" />
                )}
                {showComposer && (
                  <button type="button" className="ig-plus" aria-label="Add reel" onClick={openComposer}>
                    <IconCameraPlus />
                  </button>
                )}
                <div className="ig-actions">
                  <button type="button" onClick={() => toggleLike(reel)} aria-label="Like">
                    <IconHeart filled={liked} />
                    <small>{fmt(reel.likes_count)}</small>
                  </button>
                  <button type="button" onClick={() => openComments(reel)} aria-label="Comment">
                    <IconComment />
                    <small>{fmt(reel.comments_count)}</small>
                  </button>
                  <button type="button" onClick={() => shareReel(reel)} aria-label="Share">
                    <IconShare />
                    <small>{fmt(reel.shares_count)}</small>
                  </button>
                  <button type="button" onClick={() => toggleSave(reel)} aria-label="Save">
                    <IconSave filled={saved} />
                    <small>{fmt(reel.saves_count)}</small>
                  </button>
                  <button type="button" onClick={() => setMuted((m) => !m)} aria-label="Audio">
                    <IconMute muted={muted} />
                  </button>
                  {canDelete && (
                    <button type="button" onClick={() => deleteReel(reel)} aria-label="Delete reel">
                      <IconTrash />
                    </button>
                  )}
                </div>
                <div className="ig-meta">
                  <button
                    type="button"
                    className="ig-profile"
                    onClick={(e) => {
                      e.stopPropagation();
                      openAuthor(reel);
                    }}
                  >
                    <span className="ig-avatar">{(reel.author_name || 'M').slice(0, 1).toUpperCase()}</span>
                    <span className="ig-profile-text">
                      <strong>@{reel.author_name || 'member'}</strong>
                    </span>
                  </button>
                  <p>{reel.title || reel.description}</p>
                </div>
              </article>
            );
          })}
        </div>
      )}

      {posting &&
        typeof document !== 'undefined' &&
        createPortal(
          <div className="ig-upload-bar" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={uploadPct}>
            <div className="ig-upload-bar-track">
              <div className="ig-upload-bar-fill" style={{ width: `${Math.max(uploadPct, 8)}%` }} />
            </div>
            <span>{uploadPct < 100 ? `Uploading ${uploadPct}%` : 'Posting…'}</span>
          </div>,
          document.body
        )}
      {composeOpen && (
        <div className="ig-modal" onClick={() => { if (!posting) setComposeOpen(false); }}>
          <form className="ig-sheet" onClick={(e) => e.stopPropagation()} onSubmit={postReel}>
            <h3>New reel</h3>
            <p>Pick a video from camera or gallery. MP4 / WebM / MOV, up to 60 MB.</p>
            <input
              type="file"
              accept="video/mp4,video/webm,video/quicktime,video/*"
              required
              disabled={posting}
              onChange={(e) => pickVideo(e.target.files?.[0])}
            />
            {videoPreview && (
              <video src={videoPreview} controls playsInline className="ig-preview" />
            )}
            <textarea
              required
              value={caption}
              onChange={(e) => setCaption(e.target.value)}
              placeholder="Write a caption…"
              rows={3}
              disabled={posting}
            />
            {posting && (
              <div className="ig-sheet-progress-wrap">
                <div className="ig-sheet-progress">
                  <div className="ig-sheet-progress-fill" style={{ width: `${Math.max(uploadPct, 8)}%` }} />
                </div>
                <p className="ig-sheet-progress-label">{uploadPct < 100 ? `Uploading ${uploadPct}%` : 'Posting…'}</p>
              </div>
            )}
            <div className="ig-sheet-actions">
              <button type="button" disabled={posting} onClick={() => setComposeOpen(false)}>Cancel</button>
              <button type="submit" disabled={posting}>{posting ? `${uploadPct}%` : 'Post & save'}</button>
            </div>
          </form>
        </div>
      )}

      {commentReel && (
        <div className="ig-modal" onClick={() => setCommentReel(null)}>
          <div className="ig-sheet" onClick={(e) => e.stopPropagation()}>
            <h3>Comments</h3>
            <div className="ig-comments">
              {comments.length === 0 && <p>No comments yet.</p>}
              {comments.map((c) => (
                <div key={c.id} className="ig-comment">
                  <b>{c.author_name || 'Member'}</b>
                  <span>{c.body}</span>
                </div>
              ))}
            </div>
            <form onSubmit={sendComment} className="ig-comment-form">
              <input value={commentText} onChange={(e) => setCommentText(e.target.value)} placeholder="Add a comment…" />
              <button type="submit">Post</button>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
