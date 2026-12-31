import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useNavigate } from 'react-router-dom';
import { color, font } from '../theme/tokens';
import { useStore } from '../state/store';
import { api } from '../api/client';
import { useMediaQuery } from './useMediaQuery';

/**
 * The round "Talk to support" button in the bottom corner.
 *
 * An ISP's staff use it to chat with the platform's support team. The platform owner gets the other end: the same
 * button lists the ISPs waiting for an answer and replies in place (the chats are also in Live support, marked ISP).
 */
const SEEN_KEY = 'vl-support-seen';

function BubbleIcon() {
  return (
    <svg width="30" height="30" viewBox="0 0 32 32" aria-hidden="true">
      <path d="M16 4.5c-6.9 0-12 4.6-12 10.4 0 3.2 1.6 6 4.2 7.9l-.9 4.4 4.6-2.5c1.3.4 2.7.6 4.1.6 6.9 0 12-4.6 12-10.4S22.9 4.5 16 4.5z" fill="#fff" />
      <path d="M11.2 16.6c1.2 1.6 2.9 2.4 4.8 2.4s3.6-.8 4.8-2.4" fill="none" stroke="#1b2129" strokeWidth="2" strokeLinecap="round" />
    </svg>
  );
}

function WhatsAppIcon() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true" fill="#fff">
      <path d="M12 2.2A9.8 9.8 0 0 0 3.6 17l-1.3 4.8 4.9-1.3A9.8 9.8 0 1 0 12 2.2zm0 17.9c-1.5 0-3-.4-4.2-1.2l-.3-.2-2.9.8.8-2.8-.2-.3A8.1 8.1 0 1 1 12 20.1zm4.5-6.1c-.2-.1-1.5-.7-1.7-.8-.2-.1-.4-.1-.6.1l-.8 1c-.1.2-.3.2-.5.1a6.7 6.7 0 0 1-3.3-2.9c-.3-.4.3-.4.7-1.4.1-.2 0-.3 0-.5l-.8-1.8c-.2-.5-.4-.4-.6-.4h-.5c-.2 0-.5.1-.7.3-.2.3-.9.9-.9 2.2s.9 2.5 1.1 2.7c.1.2 1.8 2.8 4.4 3.9 1.6.7 2.3.8 3.1.6.5-.1 1.5-.6 1.7-1.2.2-.6.2-1.1.2-1.2-.1-.1-.3-.2-.6-.3z" />
    </svg>
  );
}

const when = (ts) => new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

function Thread({ messages, mineSender, emptyText }) {
  const end = useRef(null);
  useEffect(() => { end.current?.scrollIntoView({ block: 'end' }); }, [messages.length]);
  return (
    <div style={{ flex: 1, overflowY: 'auto', padding: '12px 12px 4px', display: 'flex', flexDirection: 'column', gap: 8, background: color.subtleBg }}>
      {!messages.length && <div style={{ margin: 'auto', textAlign: 'center', fontSize: 13, color: color.muted, padding: 20 }}>{emptyText}</div>}
      {messages.map((m) => {
        const mine = m.sender === mineSender;
        return (
          <div key={m.id} style={{ alignSelf: mine ? 'flex-end' : 'flex-start', maxWidth: '82%' }}>
            <div style={{
              background: mine ? color.green : color.cardBg, color: mine ? '#fff' : color.ink,
              border: mine ? 'none' : `1px solid ${color.line}`, borderRadius: 14,
              borderBottomRightRadius: mine ? 4 : 14, borderBottomLeftRadius: mine ? 14 : 4,
              padding: '8px 11px', fontSize: 13.5, lineHeight: 1.4, whiteSpace: 'pre-wrap', wordBreak: 'break-word',
            }}>
              {m.body}
            </div>
            <div style={{ fontSize: 10.5, color: color.muted, marginTop: 2, textAlign: mine ? 'right' : 'left' }}>
              {(m.author ?? (m.sender === 'bot' ? 'Assistant' : null)) ? `${m.author ?? 'Assistant'} · ` : ''}{when(m.created_at)}
            </div>
          </div>
        );
      })}
      <div ref={end} />
    </div>
  );
}

function Composer({ onSend, placeholder }) {
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const send = async () => {
    const t = text.trim();
    if (!t || busy) return;
    setBusy(true);
    try { await onSend(t); setText(''); } finally { setBusy(false); }
  };
  return (
    <div style={{ display: 'flex', gap: 8, padding: 10, borderTop: `1px solid ${color.line}`, background: color.cardBg }}>
      <textarea
        value={text}
        rows={Math.min(4, Math.max(1, text.split('\n').length))}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); } }}
        placeholder={placeholder}
        style={{ flex: 1, resize: 'none', border: `1px solid ${color.line}`, borderRadius: 10, padding: '8px 10px', font: `13.5px ${font.sans}`, outline: 'none' }}
      />
      <button
        type="button" onClick={send} disabled={busy || !text.trim()} aria-label="Send"
        style={{ border: 'none', borderRadius: 10, background: color.green, color: '#fff', padding: '0 14px', fontWeight: 600, cursor: 'pointer', opacity: busy || !text.trim() ? 0.5 : 1 }}
      >
        Send
      </button>
    </div>
  );
}

/** ISP side: one conversation with the platform's support team. */
function IspPanel({ open, onUnread }) {
  const store = useStore();
  const [messages, setMessages] = useState([]);
  const [available, setAvailable] = useState(null);
  const [whatsapp, setWhatsapp] = useState(null);
  const [chatId, setChatId] = useState(null);
  const last = useRef(0);

  const poll = useCallback(async () => {
    try {
      const r = await api.platformSupport(last.current);
      setAvailable(r.available);
      setWhatsapp(r.whatsapp ?? null);
      setChatId(r.chatId ?? null);
      if (!r.chatId) { last.current = 0; setMessages([]); return; }
      if (r.messages.length) {
        last.current = r.messages[r.messages.length - 1].id;
        setMessages((m) => [...m, ...r.messages.filter((x) => !m.some((y) => y.id === x.id))]);
      }
    } catch { /* offline for a moment: try again on the next tick */ }
  }, []);

  useEffect(() => {
    poll();
    const t = setInterval(poll, open ? 4000 : 30000);
    return () => clearInterval(t);
  }, [open, poll]);

  // Unread = replies from support newer than the last one seen with the panel open.
  useEffect(() => {
    const replies = messages.filter((m) => m.sender === 'staff');
    const newest = replies.length ? replies[replies.length - 1].id : 0;
    if (open) { localStorage.setItem(SEEN_KEY, String(newest)); onUnread(0); return; }
    const seen = Number(localStorage.getItem(SEEN_KEY)) || 0;
    onUnread(replies.filter((m) => m.id > seen).length);
  }, [messages, open, onUnread]);

  if (available === false) {
    return <div style={{ padding: 20, fontSize: 13, color: color.muted }}>Support chat is not available right now.</div>;
  }
  const waText = `Hello, this is ${store.session?.name ?? ''} from ${store.session?.company ?? 'our ISP'}. I need help with: `;
  return (
    <>
      <div style={{ display: 'flex', gap: 8, padding: '10px 12px', borderBottom: `1px solid ${color.line}`, background: color.cardBg }}>
        {whatsapp ? (
          <a
            href={`https://wa.me/${whatsapp}?text=${encodeURIComponent(waText)}`} target="_blank" rel="noopener noreferrer"
            style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 7, padding: '8px 10px', borderRadius: 10, background: '#25d366', color: '#fff', fontWeight: 600, fontSize: 13, textDecoration: 'none' }}
          >
            <WhatsAppIcon /> WhatsApp us
          </a>
        ) : <span style={{ flex: 1, fontSize: 12, color: color.muted, alignSelf: 'center' }}>Chat with the support team here.</span>}
        {chatId && (
          <button
            type="button"
            onClick={async () => {
              if (!window.confirm('End this chat? Writing again starts a new one.')) return;
              try {
                await api.endPlatformSupport();
                last.current = 0;
                setMessages([]);
                setChatId(null);
                store.toast('Chat ended');
              } catch (e) { store.toast(e.message); }
            }}
            style={{ border: `1px solid ${color.line}`, background: color.cardBg, color: color.inkSoft, borderRadius: 10, padding: '8px 12px', fontSize: 13, fontWeight: 600, cursor: 'pointer' }}
          >
            End chat
          </button>
        )}
      </div>
      <Thread
        messages={messages}
        mineSender="visitor"
        emptyText="Ask us anything: payments, routers, SMS, billing. We usually answer within minutes during working hours."
      />
      <Composer
        placeholder="Type your message…"
        onSend={async (t) => {
          try { await api.sendPlatformSupport(t); await poll(); } catch (e) { store.toast(e.message); throw e; }
        }}
      />
    </>
  );
}

/** Platform owner side: the ISPs waiting, and the conversation picked. */
function OwnerPanel({ open, onUnread }) {
  const store = useStore();
  const navigate = useNavigate();
  const [chats, setChats] = useState([]);
  const [active, setActive] = useState(null);
  const [messages, setMessages] = useState([]);
  const last = useRef(0);

  const loadChats = useCallback(async () => {
    try {
      const all = await api.liveChats();
      const isp = all.filter((c) => c.channel === 'isp')
        .sort((a, b) => new Date(b.last_visitor_at ?? b.started_at) - new Date(a.last_visitor_at ?? a.started_at));
      setChats(isp);
      onUnread(isp.filter((c) => c.status === 'waiting').length);
    } catch { /* try again on the next tick */ }
  }, [onUnread]);

  const loadThread = useCallback(async () => {
    if (!active) return;
    try {
      const r = await api.chatMessages(active.id, last.current);
      if (r.messages.length) {
        last.current = r.messages[r.messages.length - 1].id;
        setMessages((m) => [...m, ...r.messages.filter((x) => !m.some((y) => y.id === x.id))]);
      }
    } catch { /* closed elsewhere */ }
  }, [active]);

  useEffect(() => {
    loadChats();
    const t = setInterval(loadChats, open ? 8000 : 30000);
    return () => clearInterval(t);
  }, [open, loadChats]);
  useEffect(() => {
    last.current = 0;
    setMessages([]);
    if (!active) return undefined;
    loadThread();
    const t = setInterval(loadThread, 4000);
    return () => clearInterval(t);
  }, [active, loadThread]);

  if (active) {
    return (
      <>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '8px 10px', borderBottom: `1px solid ${color.line}`, fontSize: 13 }}>
          <button type="button" onClick={() => { setActive(null); loadChats(); }} style={{ border: 'none', background: 'none', cursor: 'pointer', fontSize: 16, color: color.inkSoft }} aria-label="Back">←</button>
          <b style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{active.display_name}</b>
          <button
            type="button"
            onClick={async () => {
              if (!window.confirm(`Close the conversation with ${active.display_name}?`)) return;
              await api.closeChat(active.id).catch(() => {});
              setActive(null);
              loadChats();
            }}
            style={{ border: `1px solid ${color.line}`, background: color.cardBg, borderRadius: 8, fontSize: 12, padding: '3px 8px', cursor: 'pointer' }}
          >
            Close
          </button>
        </div>
        <Thread messages={messages} mineSender="staff" emptyText="No messages yet." />
        <Composer
          placeholder={`Reply to ${active.display_name}…`}
          onSend={async (t) => {
            try { await api.sendChatReply(active.id, t); await loadThread(); } catch (e) { store.toast(e.message); throw e; }
          }}
        />
      </>
    );
  }
  const noWhatsapp = !store.settings?.org?.support_phone;
  return (
    <div style={{ flex: 1, overflowY: 'auto' }}>
      {noWhatsapp && (
        <div style={{ margin: 10, padding: '9px 11px', borderRadius: 10, background: color.amberBg, color: color.amberInk, fontSize: 12.5, lineHeight: 1.45 }}>
          ISPs get a WhatsApp us button once your Support WhatsApp is saved.{' '}
          <button type="button" onClick={() => navigate('/settings?tab=general')} style={{ border: 'none', background: 'none', padding: 0, color: color.amberInk, fontWeight: 700, textDecoration: 'underline', cursor: 'pointer', font: 'inherit' }}>Add it in Settings</button>
        </div>
      )}
      {!chats.length && <div style={{ padding: 24, textAlign: 'center', fontSize: 13, color: color.muted }}>No ISP is waiting for support.</div>}
      {chats.map((c) => (
        <button
          key={c.id} type="button" onClick={() => setActive(c)}
          style={{ display: 'flex', width: '100%', alignItems: 'center', gap: 10, padding: '11px 14px', border: 'none', borderBottom: `1px solid ${color.line}`, background: color.cardBg, cursor: 'pointer', textAlign: 'left' }}
        >
          <span style={{ width: 8, height: 8, borderRadius: 4, flex: 'none', background: c.status === 'waiting' ? color.rust : 'transparent' }} />
          <span style={{ flex: 1, minWidth: 0 }}>
            <span style={{ display: 'block', fontWeight: 600, fontSize: 13.5, color: color.ink, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{c.display_name}</span>
            <span style={{ fontSize: 11.5, color: color.muted }}>{c.status === 'waiting' ? 'Waiting for an answer' : 'Answered'} · {when(c.last_visitor_at ?? c.started_at)}</span>
          </span>
        </button>
      ))}
      <div style={{ padding: 12, textAlign: 'center' }}>
        <button type="button" onClick={() => navigate('/live-support')} style={{ border: 'none', background: 'none', color: color.green, cursor: 'pointer', fontSize: 12.5 }}>
          Open Live support
        </button>
      </div>
    </div>
  );
}

export default function SupportBubble() {
  const store = useStore();
  const isMobile = useMediaQuery('(max-width: 700px)');
  const [open, setOpen] = useState(false);
  const [unread, setUnread] = useState(0);
  const owner = !!store.session?.superAdmin;
  const allowed = owner || !!store.session?.perms?.['platform_support.chat'];
  if (!store.session || !allowed) return null;

  // Rendered straight into <body>: the page container carries a transform (page animations, glass theme), and inside
  // one, position: fixed sticks to the container instead of the screen, so the button only showed after scrolling.
  return createPortal(
    <>
      {open && (
        <div
          role="dialog" aria-label={owner ? 'ISP support' : 'Talk to support'}
          style={{
            position: 'fixed', zIndex: 850, right: isMobile ? 8 : 20, bottom: isMobile ? 80 : 92,
            width: isMobile ? 'calc(100vw - 16px)' : 360, height: isMobile ? '70vh' : 480, maxHeight: 'calc(100vh - 120px)',
            background: color.cardBg, border: `1px solid ${color.line}`, borderRadius: 16, overflow: 'hidden',
            boxShadow: '0 18px 48px rgba(16, 24, 40, .22)', display: 'flex', flexDirection: 'column',
            animation: 'vl-support-pop .18s ease-out',
          }}
        >
          <div style={{ padding: '12px 14px', background: '#1b2129', color: '#fff', display: 'flex', alignItems: 'center', gap: 10 }}>
            <div style={{ flex: 1 }}>
              <div style={{ fontWeight: 600, fontSize: 14.5 }}>{owner ? 'ISP support' : 'Talk to support'}</div>
              <div style={{ fontSize: 11.5, opacity: 0.75 }}>{owner ? 'ISPs asking the platform for help' : 'Chat with the platform support team'}</div>
            </div>
            <button type="button" onClick={() => setOpen(false)} aria-label="Close" style={{ border: 'none', background: 'none', color: '#fff', fontSize: 20, cursor: 'pointer', lineHeight: 1 }}>×</button>
          </div>
          {owner ? <OwnerPanel open={open} onUnread={setUnread} /> : <IspPanel open={open} onUnread={setUnread} />}
        </div>
      )}
      {/* Mounted while closed too, so the unread count stays current. */}
      {!open && <div style={{ display: 'none' }}>{owner ? <OwnerPanel open={false} onUnread={setUnread} /> : <IspPanel open={false} onUnread={setUnread} />}</div>}
      <button
        type="button"
        onClick={() => setOpen((x) => !x)}
        aria-label={owner ? 'ISP support chats' : 'Talk to support'}
        title={owner ? 'ISP support chats' : 'Talk to support'}
        style={{
          position: 'fixed', zIndex: 850, right: isMobile ? 14 : 22, bottom: isMobile ? 18 : 24,
          width: 58, height: 58, borderRadius: '50%', border: 'none', cursor: 'pointer',
          background: 'radial-gradient(circle at 35% 30%, #2b3440, #12171d)', boxShadow: '0 8px 22px rgba(10, 14, 20, .35)',
          display: 'grid', placeItems: 'center', transition: 'transform .15s ease',
        }}
        onMouseEnter={(e) => { e.currentTarget.style.transform = 'scale(1.06)'; }}
        onMouseLeave={(e) => { e.currentTarget.style.transform = 'none'; }}
      >
        {open ? <span style={{ color: '#fff', fontSize: 26, lineHeight: 1 }}>×</span> : <BubbleIcon />}
        {!open && unread > 0 && (
          <span style={{ position: 'absolute', top: 2, right: 2, minWidth: 19, height: 19, borderRadius: 10, background: '#e5484d', color: '#fff', fontSize: 11, fontWeight: 700, display: 'grid', placeItems: 'center', padding: '0 5px', border: '2px solid #fff' }}>
            {unread > 9 ? '9+' : unread}
          </span>
        )}
      </button>
      <style>{'@keyframes vl-support-pop{from{opacity:0;transform:translateY(10px) scale(.97)}to{opacity:1;transform:none}}'}</style>
    </>,
    document.body,
  );
}
