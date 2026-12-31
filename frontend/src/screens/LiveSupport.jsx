import React, { useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { color, font, radius } from '../theme/tokens';
import { useStore } from '../state/store';
import { api } from '../api/client';
import { useMediaQuery } from '../app/useMediaQuery';
import { Button, Card, Empty, Grid, Input, Screen, Stat, Textarea } from '../ui/primitives';

const CANNED = [
  'Thanks for reaching out — checking your line now.',
  'There is an outage at your site. Engineers are on it.',
  'Your account has expired. Pay via the paybill to reconnect.',
  'Please restart the router and tell me if the light turns green.',
];

/*
 * What to say back. Each entry is a kind of message customers send, matched on the client's last message, with a reply that is ready to send
 * (and to edit first). A message in Swahili gets the Swahili reply first. The same answers the assistant gives, in a person's voice.
 */
const SW = /\b(nime\w+|sijui|siwezi|sina|haifanyi|imeenda|wapi|gani|nisaidie|tafadhali|naomba|lipia|pesa|bado|nyumba|kuunganisha|msaada|nataka)\b/i;
const SUGGEST = [
  { re: /\b(another|extra|second|more|additional|ingine|nyingine) router|extender|booster|mesh|access point|every room|(does ?n[o']?t|not|haifiki) reach|upstairs|bedrooms?/i,
    en: "We can extend your Wi-Fi to every room with a second router or access point linked to your main one. Our technician will visit, check the house and tell you the best option and the cost before installing anything. Which rooms have weak or no Wi-Fi, and when can we visit?",
    sw: 'Tunaweza kufanya Wi-Fi ifike kila chumba kwa router ya pili au access point inayounganishwa na router yako kuu. Fundi wetu atakuja kukagua nyumba na kukuambia njia bora na gharama kabla ya kuweka chochote. Ni vyumba gani Wi-Fi haifiki, na tuje lini?' },
  { re: /\b(tv|television|decoder|console|playstation|xbox)\b/i,
    en: "A TV package is linked to the TV that was chosen when paying, not to your phone, so your phone won't show it. Please send me the M-Pesa message of that payment and I'll tell you which device it's on, and move it to your TV if it went to the wrong one.",
    sw: 'Kifurushi cha TV kinaunganishwa na TV iliyochaguliwa wakati wa kulipa, si simu yako, ndiyo maana simu haikionyeshi. Tafadhali nitumie ujumbe wa M-Pesa wa malipo hayo nikuambie kiko kwenye kifaa gani, na nikihamishie TV yako kama kilienda kwingine.' },
  { re: /\b(difficult|hard|trouble|unable|can'?t|cannot|siwezi)\b.*\b(connect|wi-?fi|wifi|unganisha|ingia)|login page|page (won'?t|does ?n[o']?t) open/i,
    en: "Let's get you connected:\n1. Open Settings → Wi-Fi and tap our network.\n2. Turn off mobile data for now.\n3. The login page should open; if not, open your browser and go to neverssl.com.\n4. Buy a package, or type your code and tap Connect.\nTell me which step it stops at and what you see on the screen.",
    sw: 'Tukuunganishe:\n1. Fungua Settings → Wi-Fi uguse mtandao wetu.\n2. Zima data ya simu kwa sasa.\n3. Ukurasa wa kuingia unafaa kufunguka; usipofunguka, fungua browser uende neverssl.com.\n4. Nunua kifurushi, au andika code yako ubonyeze Connect.\nNiambie inakwama kwenye hatua gani na unaona nini kwenye skrini.' },
  { re: /\b(already paid|i have paid|i'?ve paid|i paid|paid but|nimelipa|nimelipia|nimetuma)\b/i,
    en: "Thank you for paying. Please paste the M-Pesa confirmation message here (or just its 10-character code) and I'll find your payment and get you connected.",
    sw: 'Asante kwa kulipa. Tafadhali bandika ujumbe wa M-Pesa hapa (au code yake ya herufi 10) nitafute malipo yako na kukuunganisha.' },
  { re: /\b(how (do|can|to) (i )?(pay|buy)|paybill|till|nalipaje|kulipa|lipa)\b/i,
    en: 'Here is how to pay:\n1. Connect to our Wi-Fi and pick a package on the login page.\n2. Type your M-Pesa number and tap Pay.\n3. Enter your M-Pesa PIN on the prompt.\n4. You are connected in a few seconds and your code comes by SMS.\nFor home internet: Lipa na M-Pesa → Pay Bill, with the business and account number on your invoice.',
    sw: 'Jinsi ya kulipa:\n1. Unganisha na Wi-Fi yetu, uchague kifurushi kwenye ukurasa wa kuingia.\n2. Andika nambari yako ya M-Pesa ubonyeze Pay.\n3. Weka PIN yako ya M-Pesa.\n4. Utaunganishwa baada ya sekunde chache na code itakuja kwa SMS.\nIntaneti ya nyumbani: Lipa na M-Pesa → Pay Bill, na business number na account number zilizo kwenye invoice yako.' },
  { re: /\b(code|voucher)\b.*\b(not working|invalid|wrong|rejected|in use|haifanyi|imekataa)/i,
    en: "Sorry about that. Please send me the code and the M-Pesa message, and I'll check it. Meanwhile, turn off \"Private Wi-Fi address\" (iPhone) or \"Randomized MAC\" (Android) for our network and try again.",
    sw: 'Pole kwa hilo. Tafadhali nitumie code na ujumbe wa M-Pesa niangalie. Kwa sasa, zima "Private Wi-Fi address" (iPhone) au "Randomized MAC" (Android) kwa mtandao wetu kisha ujaribu tena.' },
  { re: /\b(slow|dropping|disconnect\w*|buffering|haina speed|inakata)\b/i,
    en: "Sorry it's slow. Please switch the router off for 30 seconds and on again, and move closer to it. I'm checking your line from here meanwhile.",
    sw: 'Pole kwa intaneti kuwa polepole. Tafadhali zima router kwa sekunde 30 kisha uiwashe, na usogee karibu nayo. Naangalia laini yako kutoka huku.' },
  { re: /\b(help|assist|nisaidie|msaada|saidia|problem|shida)\b/i,
    en: "Of course, I'm here to help. What is happening? If it's about a payment, please paste the M-Pesa message.",
    sw: 'Sawa, niko hapa kukusaidia. Nini kinaendelea? Kama ni kuhusu malipo, tafadhali bandika ujumbe wa M-Pesa.' },
];

/** The replies that fit what the client last said, in their language first. */
function suggestionsFor(text) {
  const t = String(text ?? '');
  if (!t.trim()) return [];
  const sw = SW.test(t);
  const out = [];
  for (const s of SUGGEST) {
    if (!s.re.test(t)) continue;
    out.push(sw ? s.sw : s.en, sw ? s.en : s.sw);
    if (out.length >= 4) break;
  }
  return out.slice(0, 4);
}

function Bubble({ from, text, mine }) {
  return (
    <div style={{ display: 'flex', justifyContent: mine ? 'flex-end' : 'flex-start' }}>
      <div
        style={{
          maxWidth: '88%',
          overflowWrap: 'anywhere',
          background: mine ? color.green : color.tileBg,
          color: mine ? '#fff' : color.ink,
          borderRadius: 12,
          padding: '8px 11px',
          fontSize: 13,
          display: 'flex',
          flexDirection: 'column',
          gap: 3,
        }}
      >
        {!mine && <span style={{ fontSize: 10.5, fontWeight: 600, color: color.muted }}>{from}</span>}
        <span style={{ whiteSpace: 'pre-line' }}>{text}</span>
      </div>
    </div>
  );
}

/** What the visitor typed as their name, or the number they gave when they did not. */
const visitorName = (c) => {
  const wa = c.channel === 'whatsapp' ? ' (WhatsApp)' : c.channel === 'isp' ? ' (ISP)' : c.channel === 'website' ? ' (website)' : '';
  if (c.display_name && !/^(guest|hotspot guest)$/i.test(c.display_name)) return c.display_name + wa;
  return (c.visitor_ref && c.visitor_ref !== 'anonymous' ? c.visitor_ref : 'Visitor') + wa;
};

export default function LiveSupport() {
  const store = useStore();
  const isMobile = useMediaQuery('(max-width: 700px)');
  const [activeId, setActiveId] = useState(null);
  const [chats, setChats] = useState({}); // id -> [{from, text, mine}]
  const [draft, setDraft] = useState('');
  const [searchParams, setSearchParams] = useSearchParams();
  const canBot = !!store.session?.perms?.['chatbot.manage'];
  const [bot, setBot] = useState(null);
  useEffect(() => { api.liveBot().then((r) => setBot(!!r.enabled)).catch(() => setBot(false)); }, []);
  const flipBot = async () => {
    try {
      const r = await api.setLiveBot(!bot);
      setBot(!!r.enabled);
      store.toast(r.enabled ? 'Assistant turned on' : 'Assistant turned off');
    } catch (e) {
      store.toast(`Could not change it: ${e.message}`);
    }
  };

  const queue = store.liveQueue ?? [];
  const waiting = queue.filter((c) => c.status === 'waiting');
  const active = queue.filter((c) => c.status === 'active');

  /**
   * Landed on from the Dashboard's "started a chat" toast (?chat=<id>) —
   * opens straight into that conversation instead of leaving the operator
   * to find it in the queue themselves, which is the whole point of
   * clicking through a notification rather than just navigating here.
   */
  useEffect(() => {
    const wanted = searchParams.get('chat');
    if (!wanted || !queue.length) return;
    const c = queue.find((x) => x.id === wanted);
    if (!c) return;
    if (c.status === 'waiting') accept(c);
    else setActiveId(c.id);
    setSearchParams((p) => { p.delete('chat'); return p; }, { replace: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchParams, queue]);
  const current = queue.find((c) => c.id === activeId);

  const ticketsToday = (store.tickets ?? []).filter((t) => {
    const at = t.created_at ? new Date(t.created_at) : null;
    return at && at.toDateString() === new Date().toDateString();
  }).length;

  // The oldest unanswered conversation, not an average: an average of two
  // chats is meaningless, and what an agent needs to know is whether anybody
  // has been left waiting.
  const waitMinutes = waiting.reduce((worst, c) => {
    const started = c.started_at ? new Date(c.started_at) : null;
    if (!started) return worst;
    return Math.max(worst, Math.round((Date.now() - started) / 60000));
  }, 0);
  const longestWait = waiting.length ? `${waitMinutes}m` : '—';

  const thread = chats[activeId] ?? [];
  const lastClient = [...thread].reverse().find((m) => !m.mine && m.from === 'Client');
  const suggested = suggestionsFor(lastClient?.text);

  /**
   * Load the conversation and keep it current.
   *
   * The thread lived only in this component's state, so a reply went nowhere
   * and reopening a chat showed an empty window — the visitor was talking to
   * something that recorded nothing.
   *
   * Three seconds, and only for the chat on screen. Polling the whole queue
   * would grow with the number of conversations while an agent reads one.
   */
  useEffect(() => {
    if (!activeId) return undefined;
    let live = true;

    const pull = async () => {
      try {
        const { messages } = await api.chatMessages(activeId, 0);
        if (!live) return;
        setChats((c) => ({
          ...c,
          [activeId]: messages.map((m) => ({
            id: m.id,
            from: m.sender === 'staff' ? 'You' : m.sender === 'bot' ? 'Assistant' : 'Client',
            text: m.body,
            mine: m.sender === 'staff',
          })),
        }));
      } catch { /* a dropped poll is not the end of the conversation */ }
    };

    pull();
    const id = setInterval(pull, 3000);
    return () => { live = false; clearInterval(id); };
  }, [activeId]);

  const accept = async (c) => {
    try {
      await api.acceptChat(c.id, null);
      store.setCollection('liveQueue', (q) => q.map((x) => (x.id === c.id ? { ...x, status: 'active' } : x)));
      setActiveId(c.id);
      store.toast(`Chat with ${c.visitor_ref} accepted`);
    } catch (e) {
      store.toast(`Could not accept: ${e.message}`);
    }
  };

  /** Turn a chat into a ticket so it survives the agent closing the window. */
  const escalate = async (chat) => {
    const firstFromVisitor = (chats[chat.id] ?? []).find((m) => !m.mine)?.text;
    const subject = firstFromVisitor ?? `Live chat with ${chat.visitor_ref}`;
    try {
      const ticket = await api.createTicket({ subject: subject.slice(0, 120), priority: 'high' });
      store.setCollection('tickets', (ts) => [ticket, ...ts]);
      store.toast(`Escalated to ${ticket.number}`);
    } catch (e) {
      store.toast(`Could not escalate: ${e.message}`);
    }
  };

  const send = async () => {
    const body = draft.trim();
    if (!body || !activeId) return;

    // Shown immediately, then confirmed by the next poll. Waiting for the round
    // trip makes the agent wonder whether the send worked and type it again.
    setChats((c) => ({ ...c, [activeId]: [...(c[activeId] ?? []), { from: 'You', text: body, mine: true }] }));
    setDraft('');
    try {
      await api.sendChatReply(activeId, body);
      store.setCollection('liveQueue', (q) =>
        q.map((x) => (x.id === activeId ? { ...x, status: 'active' } : x)));
    } catch (e) {
      store.toast(`Not sent: ${e.message}`);
    }
  };

  /** End the conversation, for the visitor as well as here. */
  const closeChat = async () => {
    if (!activeId) return;
    try {
      await api.closeChat(activeId);
      store.setCollection('liveQueue', (q) => q.filter((x) => x.id !== activeId));
      setActiveId(null);
      store.toast('Chat closed');
    } catch (e) {
      store.toast(`Could not close: ${e.message}`);
    }
  };

  return (
    <Screen
      title="Live support"
      subtitle="Chats started by clients from the portal. The client's view is on the right, so you can see exactly what they see."
    >
      <Card
        title="Assistant"
        subtitle="Answers visitors who have paid and have no code, or cannot connect, until a person takes the chat"
        actions={canBot && bot != null ? <Button size="sm" onClick={flipBot}>{bot ? 'Turn off' : 'Turn on'}</Button> : undefined}
      >
        <span style={{ fontSize: 12.5, color: color.muted, lineHeight: 1.5 }}>
          {bot == null ? 'Checking…' : bot
            ? 'On. It greets each new chat and checks M-Pesa messages and codes against your payments. It also answers packages and prices, how to pay, slow internet, a signed-in customer\'s account and your contact details; turns new-connection requests into leads and fault reports into tickets; and takes moving, wrong-payment, Wi-Fi password and cancel requests to your team. It stops when you accept a chat, and passes a chat to you when it cannot find a payment, is asked for a person, or goes round in circles.'
            : 'Off. Chats wait for a person, as before. Turn it on to have an assistant answer "I paid but got no code" and "I cannot connect" automatically.'}
        </span>
      </Card>

      <Grid min={200} gap={14}>
        <Stat label="Waiting" value={waiting.length} tone={waiting.length ? color.amberInk : undefined} hint={waiting.length ? 'needs an agent' : 'queue clear'} />
        <Stat label="Active" value={active.length} hint="being handled" />
        {/* Both were fixed values. Tickets raised today is a real count; the
            wait is measured from when each waiting visitor arrived, which is the
            number an agent needs to know whether anyone is being left. */}
        <Stat label="Tickets today" value={ticketsToday} hint="raised by support" />
        <Stat
          label="Longest wait"
          value={longestWait}
          tone={waitMinutes > 5 ? color.amberInk : undefined}
          hint={waiting.length ? 'someone is waiting' : 'nobody waiting'}
        />
      </Grid>

      <div style={{ display: 'grid', gridTemplateColumns: isMobile ? 'minmax(0, 1fr)' : 'minmax(0, 260px) minmax(0, 1fr)', gap: 14, alignItems: 'start' }}>
        <Card title="Queue" style={isMobile && current ? { order: 2 } : undefined} subtitle={`${queue.length} open`}>
          {/* An empty page with one word on it reads as broken. Say where
              conversations come from, so an operator knows whether to wait or
              to go and turn something on. */}
          {queue.length === 0 ? (
            <div style={{ display: 'grid', gap: 6, padding: '6px 2px' }}>
              <span style={{ fontSize: 13, fontWeight: 600 }}>Nobody is waiting</span>
              <span style={{ fontSize: 12.5, color: color.muted, lineHeight: 1.5 }}>
                Chats start when a customer presses <strong>Chat with support</strong> on their
                portal, or a guest presses <strong>Talk to support</strong> on the hotspot login
                page. They appear here the moment they do — this list refreshes on its own.
              </span>
            </div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              {queue.map((c) => (
                <div
                  key={c.id}
                  onClick={() => (c.status === 'waiting' ? accept(c) : setActiveId(c.id))}
                  style={{
                    padding: '9px 11px',
                    borderRadius: radius.md,
                    cursor: 'pointer',
                    border: `1px solid ${c.id === activeId ? color.green : color.line}`,
                    background: c.id === activeId ? '#f4faf7' : '#fff',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 3,
                  }}
                >
                  <span style={{ fontSize: 13, fontWeight: 600 }}>{visitorName(c)}</span>
                  {c.visitor_ref && c.visitor_ref !== 'anonymous' && (
                    <span style={{ fontSize: 12, color: color.neutralInk, fontFamily: font.mono }}>{c.visitor_ref}</span>
                  )}
                  <span style={{ fontSize: 11.5, color: color.muted }}>
                    {c.status === 'waiting' ? (c.bot_state?.handed ? 'Assistant passed this on — click to accept' : 'Waiting — click to accept') : 'Active'}
                  </span>
                </div>
              ))}
            </div>
          )}
        </Card>

        <Card
          style={isMobile ? { order: 1 } : undefined}
          title={current ? `Chat · ${visitorName(current)}${current.visitor_ref && current.visitor_ref !== 'anonymous' ? ` · ${current.visitor_ref}` : ''}` : 'Chat'}
          actions={
            current && (
              <>
                <Button size="sm" onClick={() => escalate(current)}>Escalate</Button>
                {/* Closes it on the server too. This only dropped the row from
                    the agent's own list, so the visitor sat waiting for a reply
                    from somebody who believed the conversation was over. */}
                <Button size="sm" onClick={closeChat}>Close</Button>
              </>
            )
          }
        >
          {!current ? (
            <Empty>Pick a conversation from the queue</Empty>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              <div
                style={{
                  minHeight: 240,
                  maxHeight: 380,
                  overflowY: 'auto',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 8,
                  padding: 4,
                }}
              >
                {thread.length === 0 ? (
                  <span style={{ fontSize: 12.5, color: color.muted, textAlign: 'center', padding: '30px 0' }}>
                    No messages yet — say hello
                  </span>
                ) : (
                  thread.map((m, i) => <Bubble key={i} {...m} />)
                )}
              </div>

              {suggested.length > 0 && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
                  <span style={{ fontSize: 11, fontWeight: 600, color: color.muted }}>Suggested reply to their last message · tap to edit, then send</span>
                  <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', flexDirection: isMobile ? 'column' : 'row' }}>
                    {suggested.map((t) => (
                      <span
                        key={t}
                        title={t}
                        onClick={() => setDraft(t)}
                        style={{
                          fontSize: 11.5,
                          padding: '4px 9px',
                          borderRadius: radius.pill,
                          background: color.tileBg,
                          color: color.green,
                          border: `1px solid ${color.green}`,
                          cursor: 'pointer',
                          lineHeight: 1.4,
                        }}
                      >
                        {isMobile ? t : `${t.slice(0, 60)}…`}
                      </span>
                    ))}
                  </div>
                </div>
              )}

              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', flexDirection: isMobile ? 'column' : 'row' }}>
                {CANNED.map((t) => (
                  <span
                    key={t}
                    onClick={() => setDraft(t)}
                    style={{
                      fontSize: 11.5,
                      padding: '4px 9px',
                      borderRadius: radius.pill,
                      background: color.tileBg,
                      color: color.neutralInk,
                      cursor: 'pointer',
                      lineHeight: 1.4,
                    }}
                  >
                    {isMobile ? t : `${t.slice(0, 34)}…`}
                  </span>
                ))}
              </div>

              <div style={{ display: 'flex', gap: 8, alignItems: 'stretch' }}>
                <Textarea
                  value={draft}
                  onChange={(e) => setDraft(e.target.value)}
                  onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); } }}
                  placeholder="Type a reply… (Shift+Enter for a new line)"
                  rows={draft.includes('\n') ? Math.min(8, draft.split('\n').length + 1) : 1}
                  style={{ flex: 1, minWidth: 0, minHeight: 38, resize: 'none' }}
                />
                <Button variant="primary" onClick={send}>
                  Send
                </Button>
              </div>
            </div>
          )}
        </Card>
      </div>
    </Screen>
  );
}
