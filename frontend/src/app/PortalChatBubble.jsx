import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

/**
 * "Talk to support" on the customer portal: the round button in the corner and the chat panel it opens, the same as
 * the dashboard's and the hotspot login page's. It runs on the public live-chat endpoints (/chat/*), so support reads
 * it in Live support like any other chat; when nobody on the team is online the assistant answers.
 *
 * Signed in, the customer's name and phone are already known and the chat starts straight away; signed out, they are
 * asked first. Anything on the page can open it with: window.dispatchEvent(new Event('vl-open-chat')).
 */
const C = { ink: '#211f3d', muted: '#6d6a95', line: 'rgba(91, 75, 255, .16)', accent: '#5b4bff', head: '#1b2129' };
const field = { padding: '10px 12px', fontSize: 15, borderRadius: 9, border: `1px solid ${C.line}`, outline: 'none', width: '100%', boxSizing: 'border-box' };
const primary = { padding: '10px 14px', fontSize: 14, fontWeight: 600, borderRadius: 10, border: 'none', background: C.accent, color: '#fff', cursor: 'pointer' };

const safeJson = async (res) => {
  const text = await res.text();
  if (!text) return { error: `Support did not respond (${res.status}). Try again in a moment.` };
  try { return JSON.parse(text); } catch { return { error: 'Support did not respond. Try again in a moment.' }; }
};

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

export default function PortalChatBubble({ me, intro = null }) {
  const [open, setOpen] = useState(false);
  const [info, setInfo] = useState({ company: '', whatsapp: null });
  const [chat, setChat] = useState(null);   // { id, token, messages, note }
  const [form, setForm] = useState(null);   // { name, phone, error } while asking who they are
  const [draft, setDraft] = useState('');
  const [unread, setUnread] = useState(0);
  const seen = useRef(0);
  const end = useRef(null);

  useEffect(() => {
    fetch('/chat/info').then(safeJson).then((d) => setInfo({ company: d.company ?? '', whatsapp: d.whatsapp ?? null })).catch(() => {});
  }, []);

  const start = async (contact) => {
    setForm(null);
    setChat({ id: null, token: null, messages: [], note: 'Connecting…' });
    try {
      const res = await fetch('/chat/start', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: contact.name, phone: contact.phone }),
      });
      const d = await safeJson(res);
      if (!d.chatId) throw new Error(d.error ?? 'Support is not available');
      setChat({ id: d.chatId, token: d.token, messages: [], note: 'Someone will reply here.' });
    } catch (e) {
      setChat({ id: null, token: null, messages: [], note: e.message });
    }
  };

  const begin = () => {
    if (chat?.id) return;
    if (me?.name && me?.phone) start({ name: me.name, phone: me.phone });
    else setForm({ name: me?.name ?? '', phone: me?.phone ?? '', error: '' });
  };

  // Opened from a button elsewhere on the page.
  useEffect(() => {
    const onOpen = () => { setOpen(true); begin(); };
    window.addEventListener('vl-open-chat', onOpen);
    return () => window.removeEventListener('vl-open-chat', onOpen);
  });

  useEffect(() => {
    if (!chat?.id) return undefined;
    let live = true;
    const pull = async () => {
      try {
        const d = await safeJson(await fetch(`/chat/${chat.id}?token=${encodeURIComponent(chat.token)}&since=0`));
        if (!live || !d.messages) return;
        setChat((c) => (c?.id === chat.id
          ? { ...c, messages: d.messages, closed: d.status === 'closed', note: d.status === 'closed' ? 'Support closed this chat.' : c.note }
          : c));
      } catch { /* a dropped poll is not a failure */ }
    };
    pull();
    const t = setInterval(pull, 3000);
    return () => { live = false; clearInterval(t); };
  }, [chat?.id, chat?.token]);

  // Replies from support or the assistant while the panel is shut show as a count on the button.
  useEffect(() => {
    const theirs = (chat?.messages ?? []).filter((m) => m.sender !== 'visitor');
    if (open) { seen.current = theirs.length; setUnread(0); } else setUnread(Math.max(0, theirs.length - seen.current));
    end.current?.scrollIntoView({ block: 'end' });
  }, [chat?.messages, open]);

  const lastMsg = chat?.messages?.[chat.messages.length - 1];
  const secret = lastMsg?.sender === 'bot' && String(lastMsg.body ?? '').startsWith('🔒');

  const send = async () => {
    const body = draft.trim();
    if (!body || !chat?.id) return;
    setDraft('');
    // A password the assistant asked for (its message starts with a lock) is never shown, not even for the moment before the server blanks it.
    setChat((c) => ({ ...c, messages: [...c.messages, { id: `local-${Date.now()}`, sender: 'visitor', body: secret ? '•••••• (hidden)' : body }] }));
    try {
      await fetch(`/chat/${chat.id}/message`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: chat.token, body }) });
    } catch {
      setChat((c) => ({ ...c, note: 'That message did not send.' }));
    }
  };

  const endChat = async () => {
    if (!chat?.id || !window.confirm('End this chat?')) return;
    const { id, token } = chat;
    setChat(null);
    seen.current = 0;
    setForm(null);
    fetch(`/chat/${id}/end`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token }) }).catch(() => {});
  };

  const submitForm = () => {
    const name = form.name.trim();
    const digits = form.phone.replace(/[^0-9]/g, '');
    if (name.length < 2) return setForm((f) => ({ ...f, error: 'Please enter your name.' }));
    if (digits.length < 9 || digits.length > 13) return setForm((f) => ({ ...f, error: 'Please enter a valid phone number.' }));
    return start({ name, phone: form.phone.trim() });
  };

  const company = me?.company || info.company;
  const waText = `Hello ${company || 'support'}, ${me?.account ? `my account is ${me.account}. ` : ''}I need help with my internet.`;

  return createPortal(
    <>
      {open && (
        <div
          role="dialog" aria-label="Talk to support"
          style={{
            position: 'fixed', right: 12, bottom: 88, zIndex: 900, width: 'min(360px, calc(100vw - 24px))',
            maxHeight: 'min(540px, calc(100vh - 110px))', display: 'flex', flexDirection: 'column', overflow: 'hidden',
            background: '#fff', color: C.ink, border: `1px solid ${C.line}`, borderRadius: 16,
            boxShadow: '0 18px 48px rgba(16, 24, 40, .25)', animation: 'vl-pchat-pop .18s ease-out', fontFamily: 'inherit',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '12px 14px', background: C.head, color: '#fff' }}>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ fontWeight: 600, fontSize: 14.5 }}>Talk to support</div>
              {company && <div style={{ fontSize: 11.5, opacity: 0.75 }}>{company}</div>}
            </div>
            {chat?.id && !chat.closed && (
              <button type="button" onClick={endChat} style={{ padding: '4px 9px', fontSize: 12, borderRadius: 8, cursor: 'pointer', background: 'rgba(255,255,255,.12)', color: '#fff', border: '1px solid rgba(255,255,255,.25)' }}>
                End chat
              </button>
            )}
            <button type="button" onClick={() => setOpen(false)} aria-label="Close" style={{ background: 'none', border: 'none', color: '#fff', fontSize: 22, lineHeight: 1, cursor: 'pointer' }}>×</button>
          </div>

          {info.whatsapp && (
            <div style={{ padding: '10px 12px', borderBottom: `1px solid ${C.line}` }}>
              <a
                href={`https://wa.me/${info.whatsapp}?text=${encodeURIComponent(waText)}`} target="_blank" rel="noopener noreferrer"
                style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 7, padding: '9px 10px', borderRadius: 10, background: '#25d366', color: '#fff', fontWeight: 600, fontSize: 13.5, textDecoration: 'none' }}
              >
                <WhatsAppIcon /> WhatsApp us
              </a>
            </div>
          )}

          <div style={{ flex: 1, overflowY: 'auto', padding: 12, background: '#fafaff', display: 'flex', flexDirection: 'column', gap: 8 }}>
            {!chat && !form && (
              <div style={{ display: 'grid', gap: 10 }}>
                <span style={{ fontSize: 13.5, color: C.muted }}>{intro ?? 'Chat with our support team. We usually reply within minutes; when nobody is online, our assistant helps straight away.'}</span>
                <button type="button" style={primary} onClick={begin}>Start chat</button>
              </div>
            )}
            {!chat && form && (
              <div style={{ display: 'grid', gap: 8 }}>
                <span style={{ fontSize: 13, color: C.muted }}>Tell us who you are so support can follow up with you.</span>
                <input value={form.name} onChange={(e) => setForm((f) => ({ ...f, name: e.target.value, error: '' }))} placeholder="Your name" autoComplete="name" maxLength={60} style={field} />
                <input
                  value={form.phone} onChange={(e) => setForm((f) => ({ ...f, phone: e.target.value, error: '' }))}
                  onKeyDown={(e) => e.key === 'Enter' && submitForm()}
                  placeholder="Your phone number, e.g. 0712 345 678" inputMode="tel" autoComplete="tel" maxLength={20} style={field}
                />
                {form.error && <span style={{ fontSize: 12.5, color: '#b3261e' }}>{form.error}</span>}
                <button type="button" style={primary} onClick={submitForm}>Start chat</button>
              </div>
            )}
            {chat && chat.messages.map((m) => {
              const mine = m.sender === 'visitor';
              return (
                <span
                  key={m.id}
                  style={{
                    alignSelf: mine ? 'flex-end' : 'flex-start', maxWidth: '85%', padding: '7px 10px', borderRadius: 10, fontSize: 13.5,
                    background: mine ? C.accent : '#fff', color: mine ? '#fff' : C.ink,
                    border: mine ? 'none' : `1px solid ${C.line}`, whiteSpace: 'pre-line', wordBreak: 'break-word',
                  }}
                >
                  {m.body}
                </span>
              );
            })}
            {chat?.note && <span style={{ fontSize: 12.5, color: C.muted }}>{chat.note}</span>}
            <div ref={end} />
          </div>

          {chat?.id && !chat.closed && (
            <div style={{ display: 'flex', gap: 8, padding: 10, borderTop: `1px solid ${C.line}` }}>
              <input value={draft} onChange={(e) => setDraft(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && send()} placeholder={secret ? 'Type it here (hidden)' : 'Type your message'} type={secret ? 'password' : 'text'} autoComplete={secret ? 'off' : undefined} style={{ ...field, flex: 1 }} />
              <button type="button" style={primary} onClick={send}>Send</button>
            </div>
          )}
          {chat?.closed && (
            <div style={{ padding: 10, borderTop: `1px solid ${C.line}` }}>
              <button type="button" style={{ ...primary, width: '100%' }} onClick={() => { setChat(null); seen.current = 0; begin(); }}>Start a new chat</button>
            </div>
          )}
        </div>
      )}

      <button
        type="button"
        onClick={() => setOpen((x) => !x)}
        aria-label="Talk to support" title="Talk to support"
        style={{
          position: 'fixed', right: 18, bottom: 18, zIndex: 900, width: 58, height: 58, borderRadius: '50%', border: 'none',
          cursor: 'pointer', display: 'grid', placeItems: 'center', padding: 0,
          background: 'radial-gradient(circle at 35% 30%, #2b3440, #12171d)', boxShadow: '0 8px 22px rgba(10, 14, 20, .35)',
        }}
      >
        {open ? <span style={{ color: '#fff', fontSize: 26, lineHeight: 1 }}>×</span> : <BubbleIcon />}
        {!open && unread > 0 && (
          <span style={{ position: 'absolute', top: 2, right: 2, minWidth: 19, height: 19, borderRadius: 10, background: '#e5484d', color: '#fff', fontSize: 11, fontWeight: 700, display: 'grid', placeItems: 'center', padding: '0 5px', border: '2px solid #fff' }}>
            {unread > 9 ? '9+' : unread}
          </span>
        )}
      </button>
      <style>{'@keyframes vl-pchat-pop{from{opacity:0;transform:translateY(10px) scale(.97)}to{opacity:1;transform:none}}'}</style>
    </>,
    document.body,
  );
}
