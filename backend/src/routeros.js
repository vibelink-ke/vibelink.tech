/**
 * Pushing configuration to a MikroTik over its API, so operators do not paste
 * commands by hand.
 *
 * Reachable because the router sits on the management tunnel: the API container
 * shares the OpenVPN namespace, so 10.50.x.y:8728 is routable. Plaintext 8728 is
 * acceptable *only* because of that — this must never be aimed at a public IP.
 *
 * Everything here is idempotent. Operators re-run it after changing a secret or
 * adding a hotspot, and a second run must be a no-op rather than a duplicate
 * /radius entry, which RouterOS will happily accept and then load-balance across.
 */
import { createRequire } from 'node:module';
import nodeCrypto from 'node:crypto';
import dns from 'node:dns/promises';
import pkg from 'node-routeros';
const { RouterOSAPI } = pkg;

/**
 * node-routeros cannot read `!empty`, and RouterOS sends it whenever a query
 * matches nothing — no bridges yet, no user by that name, no hotspot profiles.
 *
 * Its packet handler falls through to a `default` branch that emits 'unknown',
 * whose listener throws from inside the socket's data callback. Nothing can catch
 * that, so it became an uncaught exception and killed the API process: the
 * browser saw a bare 502 from the proxy and the container quietly restarted.
 * Onboarding a fresh router hits it immediately, because a fresh router has none
 * of the things we look for.
 *
 * `!empty` means "done, nothing matched", which is exactly `!done` with no rows,
 * so translate it before the switch sees it. Patching a dependency is not
 * pleasant, but the alternative is writing the API protocol ourselves.
 */
{
  const require = createRequire(import.meta.url);
  const { Channel } = require('node-routeros/dist/Channel');
  if (!Channel.prototype.__emptyReplyPatched) {
    const original = Channel.prototype.processPacket;
    Channel.prototype.processPacket = function processPacket(packet) {
      if (Array.isArray(packet) && packet[0] === '!empty') packet[0] = '!done';
      return original.call(this, packet);
    };

    // Belt and braces. `!empty` is the one we hit, but the same default branch
    // catches anything else RouterOS ever sends that this library predates, and
    // the consequence is always the same: an exception thrown from inside a
    // socket callback, which nothing can catch and which ends the process.
    //
    // A reply we cannot interpret should fail the one command, not the server.
    Channel.prototype.onUnknown = function onUnknown(reply) {
      this.emit('done', this.data ?? []);
    };

    Channel.prototype.__emptyReplyPatched = true;
  }

  // The other half. Receiver.sendTagData throws UNREGISTEREDTAG when a reply
  // arrives for a tag nobody is waiting on any more — also from inside the
  // socket's data handler, also fatal.
  //
  // Ending a command early makes that certain rather than unlikely: the tag is
  // unregistered and the router's real reply for it lands a moment later. So the
  // patch above guaranteed this crash. A late or duplicate reply is not a reason
  // to take the server down; drop it.
  const { Receiver } = require('node-routeros/dist/connector/Receiver');
  if (!Receiver.prototype.__strayTagPatched) {
    Receiver.prototype.sendTagData = function sendTagData(currentTag) {
      const tag = this.tags.get(currentTag);
      if (tag) tag.callback(this.currentPacket);
      this.cleanUp();
    };
    Receiver.prototype.__strayTagPatched = true;
  }
}

/**
 * Tags every object we own — with what it is actually for, not one identical
 * blanket comment on every rule the push touches. An operator reading the
 * router's own config should be able to tell an anti-sharing mangle rule from
 * a DNS block from the expired-customer block at a glance, the same as they
 * would for anything they wrote themselves.
 *
 * The (managed) tail is the only part our own idempotency checks rely on —
 * isManaged() matches on that, not on the label before it, so every rule can
 * carry its own description and still be found, updated, and left alone by
 * the next push exactly as before.
 *
 * Kept brand-neutral on purpose — this shows up in the router's own config,
 * which a tenant's own technician reads, not just us. OLD_TAG stays matched
 * (not written) so a router tagged by an older push before this rename still
 * gets recognised as ours and relabelled the next time each rule is touched,
 * rather than orphaned and duplicated.
 */
/**
 * A short breather between heavy config-push steps (bridge, PPPoE server,
 * hotspot server, DNS proxy…), each of which makes RouterOS recompute
 * interface/routing/connection-tracking state. Fired back-to-back with no
 * gap at all, that recomputation stacked up into a CPU spike big enough to
 * starve the management tunnel mid-push on weaker boards — see the Configure
 * handler in server.js, which calls this between the biggest steps.
 */
export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const TAG = '(managed)';
const OLD_TAG = '(vibelink)';
const managed = (label) => `${label} ${TAG}`;
const isManaged = (row) => typeof row?.comment === 'string'
  && (row.comment.endsWith(TAG) || row.comment.endsWith(OLD_TAG));
// RouterOS manages a "dynamic" object's own lifecycle — created behind the
// scenes (by the hotspot server, DHCP, etc.) and gone again on its own —
// and refuses a direct remove on one outright ("can't remove dynamic
// object"), comment tag or not. A row can end up both ours-by-comment and
// dynamic (a static entry the router itself later recreated as dynamic,
// seen live after a firmware upgrade/config round-trip), so this has to be
// checked before ever attempting to remove anything "managed". Same
// dynamic-flag read bindDeviceByMac's DHCP-lease lookup already uses:
// present and not the literal string 'false'.
const isDynamic = (row) => row?.dynamic !== 'false' && row?.dynamic !== undefined;

/** Back-compat for anywhere still asking for the old blanket tag directly. */
export const MANAGED_COMMENT = managed('managed');

/** The service account. Same name on every router; the password differs per router. */
export const SERVICE_USER = 'vibelink-svc';

export async function connect({ host, port = 8728, user, password, timeoutSec = 8 }) {
  const conn = new RouterOSAPI({
    host: String(host).split('/')[0],   // routers.host is an inet and may carry /32
    port: Number(port) || 8728,
    user,
    password,
    timeout: timeoutSec,
    keepalive: false,
  });

  // RouterOSAPI is an EventEmitter, and once a connection is established it
  // re-emits every later socket error and timeout as an 'error' event. Node turns
  // an unhandled 'error' event into an uncaught exception, so a router that
  // accepted the login and then dropped the socket mid-conversation took the
  // whole API process down with it — the browser saw a bare 502 from the proxy
  // with no message, and nothing was logged because the process was already gone.
  //
  // A listener keeps it an ordinary failure. The in-flight write rejects on its
  // own, and this records why so the caller can say something useful.
  conn.on('error', (e) => { conn.__socketError = e; });

  await conn.connect();
  return conn;
}

/**
 * RouterOS's own HH:MM:SS shape for an interim-update interval, from a
 * plain seconds count — the three interim-update writes below used to
 * format their minutes-only parameter straight into the MM slot
 * (`00:${mm}:00`), which cannot express anything under a minute at all;
 * a 30-second interval needed the SS slot instead.
 */
function hhmmss(totalSeconds) {
  const s = Math.max(1, Math.round(Number(totalSeconds) || 0));
  const hh = String(Math.floor(s / 3600)).padStart(2, '0');
  const mm = String(Math.floor((s % 3600) / 60)).padStart(2, '0');
  const ss = String(s % 60).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

/**
 * Run one RouterOS command and, if it fails, say which one.
 *
 * RouterOS errors are terse and context-free -- "invalid network", "no such
 * item", "failure" -- and a push issues a dozen commands, so the message alone
 * does not identify the culprit. Real example: a hotspot push failed with
 * "invalid network" after seven successful steps, and nothing said whether that
 * was the address, the pool, the DHCP server or its network statement.
 */
async function cmd(conn, label, path, args = []) {
  try {
    return await conn.write(path, args);
  } catch (e) {
    /**
     * "no such command or directory" names a missing menu, not a missing item.
     *
     * RouterOS uses that exact wording only when a whole submenu does not
     * exist — "no such item" is the answer for an empty or absent row inside a
     * menu that is really there. /ip/hotspot and /ip/dhcp-server/... only exist
     * when the matching package is installed, enabled, and at the same version
     * as the base system, and MikroTik ships several of them as separate
     * packages that update independently. A router that served a hotspot
     * minutes earlier can still land here without the package ever being
     * disabled: `/system package print` on the router that produced this had
     * hotspot sitting at 7.21.5 against routeros and wireless at 7.24, built
     * over a month apart — a routeros upgrade that installed but has not been
     * rebooted into yet, leaving the older hotspot build unable to answer
     * anything under /ip/hotspot until the reboot reconciles the versions.
     * "Enable the package" would have been the wrong advice for exactly that
     * router, so the message covers both causes rather than guessing which.
     */
    // RouterOS names the missing segment itself, in parentheses — reading it
    // from the message rather than guessing from `path` matters because the
    // failing segment is rarely the first one: /ip/hotspot/profile/print fails
    // on "hotspot", not "ip", and picking the wrong word here failed silently,
    // falling through to the raw, unexplained RouterOS sentence exactly as
    // before.
    const missing = /^no such command.*\(([\w-]+)\)/i.exec(String(e.message ?? ''))?.[1];
    if (missing) {
      const err = new Error(
        `The router says the "${missing}" package is unavailable. Check /system package print: `
        + `if it is marked X, enable it with /system package enable ${missing} and reboot; if it `
        + `is present but its version and build date do not match routeros, an upgrade is `
        + `installed but not yet applied — reboot to bring it in line.`);
      err.step = label;
      throw err;
    }
    /**
     * A property this menu does not accept — because the menu is on an older
     * RouterOS, on a different board, or simply predates the property — is not
     * a reason to fail the whole push over it. RouterOS names the exact
     * argument it rejected ("unknown parameter comment", "unknown parameter
     * one-session-per-host"), so it can be dropped and the command sent again
     * rather than treating every optional refinement as load-bearing.
     *
     * This started narrower — comment alone, because that was the property
     * caught failing a push in practice. Generalising it is what "support
     * RouterOS 6+" has to mean in code that cannot enumerate, from memory,
     * every property RouterOS 6 lacks that a later RouterOS 7 added: PPPoE's
     * one-session-per-host, MAC-cookie fields on older hotspot builds, and
     * whatever the next board turns out to be missing. Guessing that list
     * and hardcoding it would be confidently wrong the first time a board
     * disagreed; asking the router what it just rejected is never wrong.
     *
     * Looped rather than tried once: a router can reject more than one
     * property in the same command, and each retry can only remove the one
     * RouterOS names this time. Capped at four rounds so a router that is
     * rejecting everything about a command — the wrong menu entirely, not an
     * unsupported property — fails with its real error rather than looping
     * silently.
     *
     * The cost is the same one comment-stripping always had: a row written
     * this way cannot be found again by the property that was dropped. Every
     * matcher elsewhere already keys on something the router is guaranteed to
     * accept — a name, an address, a chain — for exactly this reason.
     */
    let current = args;
    for (let round = 0; round < 4; round++) {
      // Trailing punctuation trimmed defensively — RouterOS's own wording has
      // never carried any in what has actually been seen, but matching one
      // extra character would silently fail to strip anything.
      const bad = /unknown parameter\s+(\S+)/i.exec(String(e?.message ?? ''))?.[1]?.replace(/[.,;:]+$/, '');
      if (!bad) break;
      const without = current.filter((a) => !String(a).startsWith(`=${bad}=`) && String(a) !== `=!${bad}=`);
      if (without.length === current.length) break;   // the named property was not actually in this call
      current = without;
      // Silent until now — a write that got quietly narrowed left no trace
      // an operator could ever find without reading this file. Worth knowing
      // about even though it is usually harmless (an older board lacking an
      // optional property), because "harmless" stops being true the day a
      // call site passes something that mattered.
      console.warn(`routeros: ${label} — RouterOS rejected "${bad}" as unknown, retrying without it`);
      try {
        return await conn.write(path, current);
      } catch (retry) {
        e = retry;   // try again with whatever RouterOS objects to next
      }
    }
    e.step = e.step ?? `${label} (${path} ${args.join(' ')})`;
    throw e;
  }
}

/** RouterOS returns the internal id as ".id"; every write that edits a row needs it. */
const idOf = (row) => row?.['.id'];

/**
 * Is this row already exactly what we are about to write?
 *
 * Every push is mostly a re-push — an operator presses Configure again after
 * changing one thing, or Send again after a failure — and each write is a
 * round trip over a tunnel to a router on a domestic connection, where the
 * latency, not the work, is the cost. Skipping the writes that would change
 * nothing is most of the time a second run takes.
 *
 * Deliberately pessimistic. A property missing from the printed row, a value
 * RouterOS renders differently from the way it accepts it (`disabled=no` comes
 * back as `false`), an interface returned as an internal id — all of those read
 * as "different" and the write happens. The only outcome of being wrong here is
 * a write we did not need; never a change we skipped.
 */
function unchanged(row, fields) {
  if (!row) return false;
  for (const field of fields) {
    const s = String(field);
    if (!s.startsWith('=')) return false;
    const eq = s.indexOf('=', 1);
    if (eq < 0) return false;
    const key = s.slice(1, eq);
    const value = s.slice(eq + 1);
    if (key === '.id') continue;
    // "=!x=" removes x, so the row matches only if x is already absent.
    if (key.startsWith('!')) {
      if (String(row[key.slice(1)] ?? '') !== '') return false;
      continue;
    }
    if (!(key in row)) return false;
    // A comment with a dash or other non-ASCII character comes back from the router in a different encoding than it was sent in, so
    // compared as-is it never matched and the rule was rewritten on every refresh. Compare the plain-ASCII part only.
    const plain = (x) => String(x).replace(/[^ -~]/g, '');
    // The API answers a switch with true/false but is written with yes/no, so "=disabled=no" never equalled "false" and every run re-wrote the row.
    const norm = (x) => { const t = String(x).toLowerCase(); return (t === 'yes' || t === 'true') ? 'true' : (t === 'no' || t === 'false') ? 'false' : String(x); };
    if (key === 'comment' ? plain(row[key]) !== plain(value) : norm(row[key]) !== norm(value)) return false;
  }
  return true;
}

/**
 * Create or refresh our own login.
 *
 * The point of this account is surviving the operator changing their own
 * password — which they will, and which would otherwise silently break every
 * push until someone noticed. The password is ours, random per router, and
 * stored encrypted; nobody needs to know it.
 */
export async function ensureServiceUser(conn, { user = SERVICE_USER, password }) {
  const existing = await conn.write('/user/print', [`?name=${user}`]);
  if (existing.length) {
    await cmd(conn, 'update service user', '/user/set', [
      `=.id=${idOf(existing[0])}`,
      `=password=${password}`,
      '=group=full',
      `=comment=${managed('ispBilling login')}`,
    ]);
    return { created: false };
  }
  await cmd(conn, 'create service user', '/user/add', [
    `=name=${user}`,
    `=password=${password}`,
    '=group=full',
    `=comment=${managed('ispBilling login')}`,
  ]);
  return { created: true };
}

/**
 * Point the router at our RADIUS, and let us change live sessions.
 *
 * `address` is the server's tunnel address, not its public one: RADIUS is not
 * exposed to the internet and the reply has to come back down the same tunnel.
 */
/**
 * RouterOS names the RADIUS services ppp and hotspot. Callers pass the router's role, which says pppoe or both,
 * and "pppoe" is refused outright ("invalid value for argument service"), so a PPPoE-only router could never be configured.
 */
export const radiusServices = (v) => [...new Set(String(v ?? '').split(',').map((x) => x.trim().toLowerCase())
  .flatMap((x) => (x === 'both' ? ['ppp', 'hotspot'] : x === 'pppoe' ? ['ppp'] : x ? [x] : [])))].join(',') || 'ppp,hotspot';

export async function applyRadius(conn, { serverIp, secret, coaPort = 3799, services = 'ppp,hotspot' }) {
  // Every entry aimed at our server, not only the ones we commented.
  //
  // Matching on the comment alone left hand-made entries in place: an operator
  // who ran `/radius add` themselves during setup ended up with two entries for
  // the same address holding different secrets, and RouterOS signs with whichever
  // it reaches first. FreeRADIUS then reports "invalid Message-Authenticator" and
  // drops the request, which looks like a broken secret rather than a duplicate.
  //
  // Anything pointing at this server is ours to own, however it got there.
  const mine = (await cmd(conn, 'list RADIUS servers', '/radius/print', []))
    .filter((r) => String(r.address) === String(serverIp));

  const fields = [
    `=service=${radiusServices(services)}`,
    `=address=${serverIp}`,
    `=secret=${secret}`,
    '=timeout=3s',
    `=comment=${managed('ispBilling RADIUS')}`,
  ];

  if (mine.length) {
    if (!unchanged(mine[0], fields)) {
      await cmd(conn, 'update RADIUS server', '/radius/set', [`=.id=${idOf(mine[0])}`, ...fields]);
    }
    // Any other entry for this server is debris — an interrupted run, or one
    // added by hand during setup. Leaving it means half the requests get signed
    // with a stale secret and dropped.
    for (const dupe of mine.slice(1)) {
      await cmd(conn, 'remove duplicate RADIUS server', '/radius/remove', [`=.id=${idOf(dupe)}`]);
    }
  } else {
    await cmd(conn, 'add RADIUS server', '/radius/add', fields);
  }

  // Without this the router ignores CoA entirely and speed changes wait for the
  // subscriber to reconnect — the failure everyone hits first.
  await cmd(conn, 'enable CoA', '/radius/incoming/set', ['=accept=yes', `=port=${coaPort}`]);

  return { replaced: mine.length > 1 ? mine.length - 1 : 0 };
}

/**
 * PPPoE authentication and accounting.
 *
 * interim-update matters more than it looks: without it the router reports usage
 * only when a session ends, so fair-use sees zero all day and then a cliff.
 */
export async function applyPpp(conn, { interimSeconds = 120 } = {}) {
  await conn.write('/ppp/aaa/set', [
    '=use-radius=yes',
    '=accounting=yes',
    `=interim-update=${hhmmss(interimSeconds)}`,
  ]);
}

/**
 * Same for hotspot: every profile on the box, since a router may serve several
 * sites. Routed through cmd() rather than a bare read, purely so a router
 * with no hotspot package gets the same translated message as every write
 * below — "the hotspot package is not installed" — instead of RouterOS's raw
 * "no such command or directory (hotspot)".
 */
export async function applyHotspot(conn, { interimSeconds = 300 } = {}) {
  const profiles = await cmd(conn, 'read hotspot profiles', '/ip/hotspot/profile/print', []);
  const fields = ['=use-radius=yes', `=radius-interim-update=${hhmmss(interimSeconds)}`];
  let changed = 0;
  for (const p of profiles) {
    if (unchanged(p, fields)) continue;
    await conn.write('/ip/hotspot/profile/set', [`=.id=${idOf(p)}`, ...fields]);
    changed++;
  }
  return { profiles: changed };
}

/**
 * Everything a hotspot needs, on a bridge that already exists.
 *
 * Doing this by hand is six screens in Winbox and the usual failure is a working
 * hotspot that hands out addresses from a pool the DHCP server does not own, so
 * clients associate and then sit there with no lease.
 *
 * Idempotent throughout: each step looks for the managed object by name and
 * updates it rather than adding a second one. Running it twice on a live site is
 * a no-op, which matters because the operator's instinct after any doubt is to
 * press the button again.
 */

/**
 * Keep the red error lines the router writes about RADIUS requests it cannot match ("Radius request for unknown ip", "Radius with
 * no ip provided") out of its memory log, and nothing else. RouterOS tags those lines hotspot,error,info,debug, so:
 *   the error rule drops hotspot ("error,!hotspot"), and the info rule drops anything tagged error ("info,!error"). A hotspot line
 *   with no error tag (a guest's login failing, a guest logging in) still shows, and a non-hotspot error still shows through the
 *   error rule. A "!hotspot" an earlier version put on the info or warning rule is taken off again.
 * Best-effort: a log rule that cannot be edited never stops Configure.
 */
export async function quietHotspotLog(conn) {
  let changed = 0;
  try {
    const rules = await conn.write('/system/logging/print', []);
    for (const r of rules) {
      if (r.action !== 'memory') continue;
      const list = String(r.topics ?? '').split(',').map((x) => x.trim()).filter(Boolean);
      const want = list.filter((t) => t !== '!hotspot' && t !== '!error');
      if (want.includes('error')) want.push('!hotspot');
      else if (want.includes('info')) want.push('!error');
      if (want.join(',') === list.join(',')) continue;
      await conn.write('/system/logging/set', [`=.id=${idOf(r)}`, `=topics=${want.join(',')}`]);
      changed += 1;
    }
  } catch (e) {
    console.warn('quietHotspotLog:', e.message);
  }
  return changed;
}

/**
 * Turn an operator-supplied subnet into the exact values RouterOS wants.
 *
 * Two bugs this closes. The old code took the first three octets verbatim and
 * appended .1/.10/.254, which is only right for a /24 and silently wrong for
 * anything else. And it passed the string through untouched, so a value like
 * 10.5.50.1/24 -- an address, not a network -- went to the router and came back
 * as a bare "invalid network" with nothing to say which field was at fault.
 *
 * Masking to the true network address makes 10.5.50.1/24 and 10.5.50.0/24 mean
 * the same thing, which is what the person typing it intended either way.
 *
 * .1 is the router and .10 upward the guests; below .10 stays free for printers
 * and access points that people give static addresses to.
 */
export function planNetwork(input) {
  const [addr, maskBits] = String(input ?? '').trim().split('/');
  const bits = Number(maskBits);
  const octets = String(addr).split('.').map(Number);

  if (octets.length !== 4 || octets.some((o) => !Number.isInteger(o) || o < 0 || o > 255)) {
    throw new Error(`"${input}" is not a valid IPv4 subnet. Expected something like 10.5.50.0/24.`);
  }
  // /30 is four addresses: network, gateway, one guest, broadcast. Below /8 is
  // never what anyone means on a LAN.
  if (!Number.isInteger(bits) || bits < 8 || bits > 30) {
    throw new Error(`"${input}" needs a prefix between /8 and /30. Expected something like 10.5.50.0/24.`);
  }

  const toInt = (o) => ((o[0] << 24) | (o[1] << 16) | (o[2] << 8) | o[3]) >>> 0;
  const toStr = (n) => [24, 16, 8, 0].map((sh) => (n >>> sh) & 255).join('.');

  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  const base = (toInt(octets) & mask) >>> 0;
  const broadcast = (base | (~mask >>> 0)) >>> 0;

  const gatewayInt = base + 1;
  const firstGuest = Math.min(base + 10, broadcast - 1);
  const lastGuest = broadcast - 1;

  if (gatewayInt >= broadcast) {
    throw new Error(`"${input}" is too small to run a hotspot on.`);
  }

  return {
    network: `${toStr(base)}/${bits}`,
    gateway: toStr(gatewayInt),
    poolRange: `${toStr(firstGuest)}-${toStr(lastGuest)}`,
    bits,
  };
}

export async function applyHotspotServer(conn, {
  bridge = 'bridge-lan',
  network = '10.5.50.0/24',
  interimSeconds = 300,
  dnsName = 'billing.spot',
} = {}) {
  const { network: cidr, gateway, poolRange, bits } = planNetwork(network);
  const POOL = 'hotspot-pool';
  const done = [];

  // The gateway address on the bridge. Without this the hotspot has nothing to
  // intercept on and the server silently refuses to come up.
  /**
   * Matched on the address, and asked for by interface rather than compared.
   *
   * `interface` comes back as an internal id, so comparing it to "bridge-lan"
   * never matched and each run would have added the gateway address again —
   * RouterOS allows duplicate addresses on an interface, so this one fails
   * quietly rather than loudly, which is worse.
   */
  const addrs = await conn.write('/ip/address/print', [`?interface=${bridge}`]);
  const existing = addrs.find((a) => String(a.address).startsWith(`${gateway}/`));
  if (!existing) {
    await cmd(conn, 'gateway address', '/ip/address/add', [
      `=address=${gateway}/${bits}`, `=interface=${bridge}`, `=comment=${managed('ispHotspot gateway')}`,
    ]);
    done.push(`address ${gateway}/${bits} on ${bridge}`);
  }

  // Filtered by the router rather than printed in full and searched here: on a
  // box with a long pool list that is a needless transfer over the tunnel.
  const pool = (await conn.write('/ip/pool/print', [`?name=${POOL}`]))[0];
  if (pool) await cmd(conn, 'address pool', '/ip/pool/set', [`=.id=${idOf(pool)}`, `=ranges=${poolRange}`]);
  else {
    await cmd(conn, 'address pool', '/ip/pool/add', [`=name=${POOL}`, `=ranges=${poolRange}`]);
    done.push(`pool ${poolRange}`);
  }

  /**
   * Found by the name we give it, not by its interface.
   *
   * RouterOS returns a DHCP server's `interface` as an internal id — the same
   * thing that made bridge ports look like they belonged to a bridge called
   * "*11". Comparing it to "bridge-lan" never matched, so every re-run decided
   * there was no server and tried to add a second one: "server with such name
   * already exists", and a push that had fully succeeded the first time failed
   * every time after.
   *
   * The name is ours and stable, so it is the reliable key. Asking RouterOS to
   * filter (?name=) rather than filtering here also sidesteps the question of
   * what shape any other field comes back in.
   */
  const DHCP = 'hotspot-dhcp';
  const dhcp = (await conn.write('/ip/dhcp-server/print', [`?name=${DHCP}`]))[0];
  const dhcpFields = [`=interface=${bridge}`, `=address-pool=${POOL}`, '=disabled=no',
                      `=lease-time=4h`, `=comment=${managed('ispHotspot DHCP')}`];
  if (dhcp) {
    if (!unchanged(dhcp, dhcpFields)) {
      await cmd(conn, 'DHCP server', '/ip/dhcp-server/set', [`=.id=${idOf(dhcp)}`, ...dhcpFields]);
    }
  }
  else {
    await cmd(conn, 'DHCP server', '/ip/dhcp-server/add', [`=name=${DHCP}`, ...dhcpFields]);
    done.push('dhcp server');
  }

  // The network statement is what actually gives clients a gateway and DNS. A
  // DHCP server without it leases addresses that cannot route anywhere.
  const nets = await conn.write('/ip/dhcp-server/network/print', []);
  const netRow = nets.find((n) => String(n.address) === cidr);
  const netFields = [`=address=${cidr}`, `=gateway=${gateway}`, `=dns-server=${gateway}`,
                     `=comment=${managed('ispHotspot DHCP network')}`];
  if (netRow) {
    if (!unchanged(netRow, netFields)) {
      await cmd(conn, 'DHCP network', '/ip/dhcp-server/network/set', [`=.id=${idOf(netRow)}`, ...netFields]);
    }
  }
  else {
    await cmd(conn, 'DHCP network', '/ip/dhcp-server/network/add', netFields);
    done.push('dhcp network');
  }

  // Other guest networks on this router (a second or third pool, made by hand) often have no DNS server at all: their guests get an address but cannot
  // resolve a single name, so the sign-in page never loads while people with a code (already authorized) seem fine. Where a network has no dns-server
  // and its gateway is an address of this router, the gateway is given as the DNS server. Networks that already have one are left alone.
  try {
    const mine = new Set((await conn.write('/ip/address/print', ['=.proplist=address'])).map((r) => String(r.address ?? '').split('/')[0]));
    for (const n of nets) {
      if (String(n.address) === cidr || n.dynamic === 'true') continue;
      const gw = String(n.gateway ?? '').split(',')[0].trim();
      if (!String(n['dns-server'] ?? '').trim() && gw && mine.has(gw)) {
        await cmd(conn, 'DHCP network DNS', '/ip/dhcp-server/network/set', [`=.id=${idOf(n)}`, `=dns-server=${gw}`]);
        done.push(`dns server for ${n.address}`);
      }
    }
  } catch (e) {
    console.warn('configure: other DHCP networks left as they are -', e.message);
  }

  const PROFILE = 'hsprof-billing';
  const profile = (await conn.write('/ip/hotspot/profile/print', [`?name=${PROFILE}`]))[0];
  const profileFields = [
    `=hotspot-address=${gateway}`,
    `=dns-name=${dnsName}`,
    '=use-radius=yes',
    `=radius-interim-update=${hhmmss(interimSeconds)}`,
    // http-chap needs the login page to do the hashing; plain http-pap is what
    // actually works against a Cleartext-Password in radcheck, which is what we
    // store. Offering chap here is how you get a login page that always fails.
    //
    // cookie has to be listed too, not just http-pap: it is what makes the
    // router actually honour a mac-cookie set by ensureHotspotUserProfile's
    // add-mac-cookie/mac-cookie-timeout. Those only ever *write* the cookie;
    // without "cookie" as an accepted login method here, a returning guest
    // with a perfectly valid cookie still hits the full login page every
    // time, silently defeating the whole auto-reconnect feature.
    //
    // mac is listed alongside it as a second, independent way back in: it
    // survives a cleared browser cache or a switch to a different browser
    // on the same phone (the cookie does not), at the cost of one extra
    // MAC-Radius Access-Request per new device — since nothing in radcheck
    // is keyed by MAC, that request is simply rejected and the router falls
    // straight through to the normal code-based login page, exactly as
    // before this was added.
    //
    // mac-cookie was also added here briefly (it is a real, separate
    // RouterOS login-by value — an extension of a basic method like
    // http-pap, not a synonym for mac+cookie together) but reverted: it
    // broke every voucher redemption in production with "configuration
    // error" on this fleet's RouterOS version the moment it was pushed.
    // Needs to be re-tested against a single non-production router on the
    // actual RouterOS version in use before trying again.
    '=login-by=http-pap,mac,cookie',
    // The MAC login (above) sends the device's MAC as the username; radcheck holds the MAC as its password too (ensureMacRadiusLogin).
    // RouterOS's default, mac-as-username, sends an EMPTY password, which never matches, so a returning phone always fell through
    // to the login page. This sends the MAC as the password as well.
    '=mac-auth-mode=mac-as-username-and-password',
    /**
     * Deliberately always cleared, never set.
     *
     * This used to redirect guests to the live page instead of a locally
     * cached copy — a real fix for pushHotspotPage's /tool/fetch approach
     * having its own hard-to-diagnose failures on some boards. It does not
     * work: RouterOS's own CLI and API both collapse the "//" in the https://
     * scheme down to a single slash when this property is stored (confirmed
     * against a live router — the profile came back with
     * "html-directory-override=https:/vibelink.vibelink.tech/..."), and a
     * redirect to a malformed URL does not serve a working page. Worse, a
     * value set here silently takes priority over html-directory, so once
     * it is set — including from a push made before this was understood —
     * every subsequent guest keeps getting redirected to a broken URL until
     * something explicitly clears it. That is not hypothetical: it happened
     * on this project's own router and looked like the login page itself
     * had broken, when the actual page and its styling were fine and simply
     * never being served.
     *
     * Explicitly clearing it (rather than only setting it when a value is
     * given) is what makes a push self-healing: any router still carrying a
     * stale value from before this was understood gets fixed by the next
     * ordinary Hotspot or Configure push, with no manual CLI step required.
     */
    '=html-directory-override=',
  ];
  if (profile) {
    if (!unchanged(profile, profileFields)) {
      await cmd(conn, 'hotspot profile', '/ip/hotspot/profile/set', [`=.id=${idOf(profile)}`, ...profileFields]);
    }
  }
  else {
    await cmd(conn, 'hotspot profile', '/ip/hotspot/profile/add', [`=name=${PROFILE}`, ...profileFields]);
    done.push('hotspot profile');
  }

  // Same reasoning as the DHCP server: matched on our own name, because the
  // interface comes back as an id and a second add fails on the name clash.
  const SERVER = 'hotspot-billing';
  // A hotspot server that is already on this bridge is the one to manage, whatever it is called: RouterOS allows only one per
  // interface, so looking only for our own name made Configure try to MOVE our server onto a bridge that already had another one,
  // and the router refused ("hotspot on that interface is already enabled"). Only when the bridge has none is our named server
  // found, and moved here, or created.
  const onBridge = (await conn.write('/ip/hotspot/print', [`?interface=${bridge}`]))[0];
  const server = onBridge ?? (await conn.write('/ip/hotspot/print', [`?name=${SERVER}`]))[0];
  const serverFields = [...(onBridge ? [] : [`=interface=${bridge}`]), `=profile=${PROFILE}`,
                        `=address-pool=${POOL}`, '=disabled=no'];
  if (server) {
    if (!unchanged(server, serverFields)) {
      await cmd(conn, 'hotspot server', '/ip/hotspot/set', [`=.id=${idOf(server)}`, ...serverFields]);
    }
  }
  else {
    await cmd(conn, 'hotspot server', '/ip/hotspot/add', [`=name=${SERVER}`, ...serverFields]);
    done.push('hotspot server');
  }

  // The user profile(s) every voucher names are ensured by the caller
  // (radius.js's ensureHotspotProfiles, right after this returns) rather
  // than here — they are per-bundle-duration now (hs-cookie-<N>, see that
  // function's own comment), which needs a database lookup of the
  // tenant's actual hotspot plans that this purely-RouterOS-facing
  // function has no way to do. Still just as required as it always was:
  // a router that has been through Configure but not that follow-up call
  // has none of them, and a login then fails with "unknown user profile" —
  // the code and the password are perfect and the guest is refused, the
  // same trap Mikrotik-Group set for PPPoE.

  await quietHotspotLog(conn);

  // Without this the guests have a lease and no internet, which is the single
  // most common "the hotspot does not work" report.
  const nat = await applyNat(conn, { subnet: cidr });
  if (nat.created) done.push(`NAT for ${cidr}${nat.wan ? ` out ${nat.wan}` : ''}`);

  return { gateway, pool: poolRange, changed: done, wan: nat.wan };
}

/**
 * Which interface the internet is on.
 *
 * Read from the default route rather than guessed at. Every site wires its
 * uplink differently — ether1 on one box, a PPPoE client or an LTE modem on the
 * next — and a masquerade rule pointed at the wrong interface silently does
 * nothing.
 */
export async function wanInterface(conn, ifaceNames = null) {
  const routes = await conn.write('/ip/route/print', ['?dst-address=0.0.0.0/0']);
  const live = routes.find((r) => r.active === 'true' && r['gateway-status']) ?? routes[0];

  // gateway-status reads like "41.90.1.1 reachable via ether1", so the name is
  // after " via ". On a route with no gateway-status the `gateway` field is an
  // address, not an interface — and feeding that to out-interface fails with
  // "input does not match any value of interface", taking the whole push down
  // at the firewall step. Both candidates are therefore checked against the
  // interfaces the router actually has.
  //
  // ifaceNames lets a caller that already has the list hand it in, rather than
  // this fetching its own copy — ensureBridge calls this from inside
  // uplinkPorts, and a second /interface/print over a slow tunnel was cheap to
  // avoid and not free to pay for twice on every push.
  const names = ifaceNames ?? new Set((await conn.write('/interface/print', [])).map((i) => i.name));

  const status = String(live?.['gateway-status'] ?? '');
  const via = status.includes(' via ') ? status.split(' via ').pop().trim() : null;
  if (via && names.has(via)) return via;

  /**
   * `immediate-gw`, for the route gateway-status never has an answer for.
   *
   * A static or PPPoE-assigned default route carries gateway-status —
   * "41.90.1.1 reachable via ether1" — and the check above reads it. A
   * DHCP-client-installed default route does not: RouterOS names the
   * interface a different way instead, as a %-suffix on immediate-gw itself
   * — immediate-gw=192.168.1.1%ether1 — confirmed from a router this failed
   * on, whose uplink is fed by DHCP from an upstream router rather than a
   * static gateway. Nothing here read that field before, so a router shaped
   * exactly like that one always fell through every check below and reported
   * no identifiable uplink — safe, since nothing was opened unprotected, but
   * wrong: the uplink was knowable, this just never asked the right field.
   */
  const immediate = String(live?.['immediate-gw'] ?? '');
  const viaImmediate = immediate.includes('%') ? immediate.split('%').pop().trim() : null;
  if (viaImmediate && names.has(viaImmediate)) return viaImmediate;

  const gateway = String(live?.gateway ?? '').trim();
  if (gateway && names.has(gateway)) return gateway;   // some routes name the interface directly

  // Nothing identifiable. The caller masquerades without out-interface, which
  // is broader than ideal but gets customers online — naming a wrong interface
  // achieves nothing and is far harder to spot.
  return null;
}

/**
 * Let hotspot guests resolve a name at all — which the captive-portal popup
 * depends on entirely, not just on being reachable once it appears.
 *
 * applyHotspotServer hands guests the gateway as their DNS server, but a fresh
 * RouterOS refuses queries from anyone but itself until told otherwise:
 * `/ip dns` ships with `allow-remote-requests=no`. A phone given a DNS server
 * that refuses to answer cannot resolve anything — not Apple's or Google's
 * connectivity-check host, which is what triggers the OS's own captive-portal
 * popup, and not the tenant's own domain for the login page either. The guest
 * sees "no internet" and never gets the prompt; RouterOS's own redirect never
 * gets a chance to run, because the browser never manages to open a
 * connection to redirect. This is indistinguishable from "the popup is not
 * working" and is a more common cause of it than anything in the portal page
 * itself.
 *
 * Turning `allow-remote-requests` on is not free, and MikroTik says so in its
 * own documentation: an open resolver reachable from the WAN is a standing
 * invitation to DNS amplification abuse. So this does not merely flip the
 * setting — it also blocks port 53 on the WAN interface specifically, which
 * nothing in this file has touched before. Narrow on purpose: it drops only
 * DNS queries arriving from the internet side, and nothing else — nothing
 * touches winbox, ssh, the API, or the RADIUS/OpenVPN/WireGuard traffic this
 * whole system depends on, all of which arrive on other interfaces or other
 * ports. If the uplink cannot be identified, the DNS proxy is left exactly as
 * it was found: no resolution for guests is the honest fallback next to
 * accidentally opening a resolver to the internet, the same choice applyNat
 * already makes when it cannot name an interface.
 */
const hasUpstreamDns = (dns) => !!(String(dns?.servers ?? '').trim() || String(dns?.['dynamic-servers'] ?? '').trim());

export async function applyDnsProxy(conn,{ hotspotSubnet = null } = {}) {
  const done = [];   // what was repaired on this run (the order of the guest DNS rules), reported back to the caller
  const [dns] = await conn.write('/ip/dns/print', []);
  const already = dns?.['allow-remote-requests'] === 'true' || dns?.['allow-remote-requests'] === 'yes';

  // A proxy with nowhere to forward to answers nothing either: guests get an address and the router as DNS server, and every name still fails
  // ("DNS address could not be found"). Only when the router has no resolver at all, static or learned from its uplink, is one given.
  if (!hasUpstreamDns(dns)) {
    await cmd(conn, 'DNS upstream servers', '/ip/dns/set', [`=servers=${DEFAULT_PPP_DNS}`]);
  }

  const wan = await wanInterface(conn);
  if (!wan) {
    return already
      ? { enabled: true, protected: false, note: 'DNS proxy was already open; could not confirm the uplink to firewall it' }
      : { enabled: false, protected: false, note: 'could not identify the uplink, so the DNS proxy was left off rather than opened unprotected' };
  }

  if (!already) {
    await cmd(conn, 'DNS proxy', '/ip/dns/set', ['=allow-remote-requests=yes']);
  }

  // Matched by comment prefix, not bare chain+port — a rate-limit pair added
  // below shares both of those with this rule, and matching on just chain and
  // port would have made each "fix" the other's own idempotency check thought
  // was a stray duplicate of itself.
  const rules = await conn.write('/ip/firewall/filter/print', []);
  const mine = rules.filter((r) => isManaged(r)
    && String(r.chain) === 'input' && String(r['dst-port']) === '53'
    && String(r.comment ?? '').startsWith('ispBlocking WAN DNS'));
  const fields = [
    '=chain=input', `=in-interface=${wan}`, '=protocol=udp', '=dst-port=53',
    '=action=drop', `=comment=${managed('ispBlocking WAN DNS')}`,
  ];
  if (mine.length) {
    if (!unchanged(mine[0], fields)) {
      await cmd(conn, 'block WAN DNS', '/ip/firewall/filter/set', [`=.id=${idOf(mine[0])}`, ...fields]);
    }
  } else {
    // place-before=0: a filter rule added at the end only takes effect after
    // whatever earlier rule already accepts the traffic in question, and an
    // established/related accept near the top of a typical input chain would
    // otherwise let a DNS reply through before this rule is ever reached.
    // "0" is a position in the router's whole filter list, not the input
    // chain alone — on a fresh or freshly-reset router with no firewall
    // rules at all yet, that position doesn't exist, and RouterOS rejects it
    // with "no such item" rather than just appending. Only meaningful (and
    // only valid) when there is an existing rule to land ahead of.
    await cmd(conn, 'block WAN DNS', '/ip/firewall/filter/add',
      rules.length ? [...fields, '=place-before=0'] : fields);
  }
  for (const dupe of mine.slice(1)) {
    await cmd(conn, 'remove duplicate WAN DNS block', '/ip/firewall/filter/remove', [`=.id=${idOf(dupe)}`]);
  }

  /**
   * DNS tunneling — the standard way a captive portal gets bypassed for
   * free, and exactly what a "VPN injector" app does when it finds one open.
   * `allow-remote-requests=yes` above is not optional (a guest cannot even
   * see the login popup without it — see this function's own top comment),
   * so an unauthenticated guest and a paying one reach the identical open
   * resolver either way. Nothing about the walled garden touches this: it
   * matches HTTP hosts, and a DNS query addressed to the router itself
   * never goes near it. Tools like iodine or dnscat2 — and every
   * commercial "free internet" injector app doing the same trick by
   * hand — tunnel arbitrary TCP/IP through exactly this open recursive
   * resolver, before ever paying for a voucher.
   *
   * Not blockable outright — real name resolution has to keep working, for
   * everyone, paid or not, or the portal itself stops appearing. Rate-limited
   * instead: RouterOS's own leaky-bucket `limit` matcher accepts up to 40
   * packets/sec (bursting to 80) per guest address, and anything over that
   * budget falls through to the drop rule beneath it. Ordinary browsing
   * fires a handful of small queries per page; a tunnel needs sustained
   * throughput through the same 53/udp path to be worth anything, and this
   * caps it at a small fraction of dial-up speed — resolvable, not usable.
   */
  if (hotspotSubnet) {
    const dnsRules = await conn.write('/ip/firewall/filter/print', []);
    const mineAccept = dnsRules.filter((r) => isManaged(r)
      && String(r.comment ?? '').startsWith('ispBlocking guest DNS rate accept'));
    const mineDrop = dnsRules.filter((r) => isManaged(r)
      && String(r.comment ?? '').startsWith('ispBlocking guest DNS rate drop'));

    const acceptFields = [
      '=chain=input', `=src-address=${hotspotSubnet}`, '=protocol=udp', '=dst-port=53',
      '=limit=40,80:packet', '=action=accept', `=comment=${managed('ispBlocking guest DNS rate accept')}`,
    ];
    const dropFields = [
      '=chain=input', `=src-address=${hotspotSubnet}`, '=protocol=udp', '=dst-port=53',
      '=action=drop', `=comment=${managed('ispBlocking guest DNS rate drop')}`,
    ];

    /**
     * Drop created first, accept created second — both only ever with
     * place-before=0, the one placement value the rest of this file trusts
     * (see the WAN-block rule above; an id-based place-before was tried here
     * first and dropped for mixing conventions nothing else in this codebase
     * relies on). Each successive place-before=0 insert becomes the new
     * front of the whole filter list, so creating drop and then accept, in
     * that order, is what leaves accept sitting ahead of drop — traffic
     * still inside the budget matches accept first and never reaches drop
     * at all. Only matters on the first push that creates both; an idempotent
     * re-push updates each rule in place without touching order again.
     */
    if (mineDrop.length) {
      if (!unchanged(mineDrop[0], dropFields)) {
        await cmd(conn, 'guest DNS rate drop', '/ip/firewall/filter/set', [`=.id=${idOf(mineDrop[0])}`, ...dropFields]);
      }
    } else {
      await cmd(conn, 'guest DNS rate drop', '/ip/firewall/filter/add', [...dropFields, '=place-before=0']);
    }
    for (const dupe of mineDrop.slice(1)) {
      await cmd(conn, 'remove duplicate guest DNS drop', '/ip/firewall/filter/remove', [`=.id=${idOf(dupe)}`]);
    }

    if (mineAccept.length) {
      if (!unchanged(mineAccept[0], acceptFields)) {
        await cmd(conn, 'guest DNS rate limit', '/ip/firewall/filter/set', [`=.id=${idOf(mineAccept[0])}`, ...acceptFields]);
      }
    } else {
      await cmd(conn, 'guest DNS rate limit', '/ip/firewall/filter/add', [...acceptFields, '=place-before=0']);
    }
    for (const dupe of mineAccept.slice(1)) {
      await cmd(conn, 'remove duplicate guest DNS accept', '/ip/firewall/filter/remove', [`=.id=${idOf(dupe)}`]);
    }

    /**
     * Re-checked on every push, not just when both rules are first created —
     * the comment above only ever guaranteed order at that one moment. If
     * drop already existed from an earlier push (say, before this rate-limit
     * accept rule existed at all) and accept was added later, accept's own
     * place-before=0 still puts it at the very front and everything is fine
     * — but if it ever happens the other way around (drop re-added or
     * recreated after accept already existed), drop jumps to the front and
     * every single guest DNS query matches its unconditional drop before the
     * rate budget above it is ever consulted: not "DNS tunneling throttled",
     * but DNS broken outright for every hotspot guest, silently, since the
     * accept rule's own hit counter then never moves either. Fixed in place
     * on every run rather than only trusted once at creation.
     */
    const allRules = await conn.write('/ip/firewall/filter/print', []);
    const dropIdx = allRules.findIndex((r) => String(r.comment ?? '').startsWith('ispBlocking guest DNS rate drop'));
    const acceptIdx = allRules.findIndex((r) => String(r.comment ?? '').startsWith('ispBlocking guest DNS rate accept'));
    if (dropIdx !== -1 && acceptIdx !== -1 && dropIdx < acceptIdx) {
      await cmd(conn, 'reorder guest DNS accept ahead of drop', '/ip/firewall/filter/move',
        [`=numbers=${idOf(allRules[acceptIdx])}`, `=destination=${idOf(allRules[dropIdx])}`]);
      done.push('fixed guest DNS accept/drop order');
    }
  }

  return { enabled: true, protected: true, wan, repaired: done };
}

/**
 * Let a subnet reach the internet.
 *
 * Nothing here created a NAT rule, so a hotspot or PPPoE client got an address,
 * a gateway and DNS, associated happily — and could reach nothing. Private
 * addresses do not route on the internet; without masquerade the replies have
 * nowhere to come back to. It is the one step that turns a working lease into
 * working internet, and its absence looks exactly like "connected, no internet".
 *
 * Matched on the source subnet rather than the comment alone: an operator who
 * already added masquerade by hand should not end up with two rules doing the
 * same thing.
 */
export async function applyNat(conn, { subnet, wan = null }) {
  const out = wan ?? await wanInterface(conn);

  const rules = await conn.write('/ip/firewall/nat/print', []);
  const same = rules.filter((r) => String(r.chain) === 'srcnat'
    && String(r.action) === 'masquerade'
    && String(r['src-address'] ?? '') === String(subnet));

  const fields = [
    '=chain=srcnat',
    `=src-address=${subnet}`,
    '=action=masquerade',
    `=comment=${managed('ispNat subscriber masquerade')}`,
    // out-interface is deliberately omitted when the uplink cannot be
    // determined: masquerading out of every interface is wrong in principle but
    // still gets customers online, whereas naming the wrong interface does
    // nothing at all and is far harder to spot.
    ...(out ? [`=out-interface=${out}`] : []),
  ];

  if (same.length) {
    if (!unchanged(same[0], fields)) {
      await cmd(conn, 'NAT rule', '/ip/firewall/nat/set', [`=.id=${idOf(same[0])}`, ...fields]);
    }
    return { created: false, wan: out };
  }
  await cmd(conn, 'NAT rule', '/ip/firewall/nat/add', fields);
  return { created: true, wan: out };
}

/**
 * Every IPv4 address a hostname answers with, asked of the system resolver and of three public ones, twice. A hostname behind a CDN (Cloudflare) can
 * answer with a different address from one resolver, or one moment, to the next, and the router's IP-level allow is only as good as this list.
 */
export async function resolveEverywhere(host) {
  const out = new Set();
  const ask = async (resolver) => { try { for (const ip of await resolver.resolve4(host)) out.add(ip); } catch { /* that resolver has no answer */ } };
  const resolvers = [dns];
  for (const server of ['1.1.1.1', '8.8.8.8', '9.9.9.9']) {
    try { const r = new dns.Resolver(); r.setServers([server]); resolvers.push(r); } catch { /* skip */ }
  }
  for (let round = 0; round < 2; round += 1) await Promise.all(resolvers.map(ask));
  return [...out];
}

/**
 * Hosts reachable before anyone logs in.
 *
 * Without this a customer with no credit cannot reach M-Pesa to buy any, and the
 * hotspot is a shop with the door locked from the inside. The billing portal
 * itself has to be reachable for the same reason.
 *
 * Entries we manage are tagged and diffed against the wanted list on each
 * run — only what actually changed is touched; anything an operator added
 * by hand is left alone.
 */
export async function applyWalledGarden(conn, hosts = []) {
  const wanted = [...new Set(hosts.map((h) => String(h).trim()).filter(Boolean))];

  /**
   * Diffed, not rebuilt — this used to remove every managed row and re-add
   * the entire list on every single push, even when nothing had changed. On
   * a walled garden of any real size that is dozens of back-to-back RouterOS
   * writes for zero actual change, every push, forever — on a weak board
   * that burst of control-plane work was enough to spike CPU to 100% and
   * knock the management tunnel out mid-push. Now it only touches rows that
   * actually need to move, so a re-push with an unchanged list is a no-op,
   * same as every other apply* function here.
   */
  const current = await conn.write('/ip/hotspot/walled-garden/print', []);
  const mine = current.filter((r) => isManaged(r) && !isDynamic(r));
  const have = new Set(mine.map((r) => r['dst-host']));

  const toRemove = mine.filter((r) => !wanted.includes(r['dst-host']));
  const toAdd = wanted.filter((h) => !have.has(h));

  // Still paced even after diffing to a minimal set — a router being onboarded
  // for the first time has nothing managed yet, so the whole list is new adds
  // in one go. A short gap between writes gives the router's control plane a
  // breath between each rather than saturating it in one unbroken burst.
  for (const row of toRemove) {
    await conn.write('/ip/hotspot/walled-garden/remove', [`=.id=${idOf(row)}`]);
    await sleep(40);
  }
  for (const host of toAdd) {
    await conn.write('/ip/hotspot/walled-garden/add', [
      `=dst-host=${host}`, '=action=allow', `=comment=${managed('ispHotspot walled garden')}`,
    ]);
    await sleep(40);
  }

  /**
   * A second, IP-level allow for the same hosts.
   *
   * The host-based rule above matches HTTPS by having RouterOS inspect the
   * TLS ClientHello's own SNI field — confirmed live to intermittently miss
   * that match (a fragmented handshake, a timing quirk) and reset the
   * connection instead of letting it through, which looks to a guest like
   * the portal randomly working, then not, then working again on retry
   * with nothing on this side ever changing. An IP-level entry needs no
   * such inspection — it is a plain destination-address match — so the
   * same host is reachable through a path that structurally cannot have
   * this failure mode. Kept alongside the host-based rule rather than
   * instead of it: DNS is resolved once per push here, not once per
   * packet, so a host whose address changes between pushes still has the
   * host-based rule covering it until the next one runs.
   */
  const ipCurrent = await conn.write('/ip/hotspot/walled-garden/ip/print', []);
  const ipMine = ipCurrent.filter((r) => isManaged(r) && !isDynamic(r));
  const wantedIps = new Set();
  for (const host of wanted) {
    const found = await resolveEverywhere(host);
    if (!found.length) console.warn(`applyWalledGarden: could not resolve ${host} for its IP-level allow`);
    for (const ip of found) wantedIps.add(ip);
  }
  const ipHave = new Set(ipMine.map((r) => String(r['dst-address']).split('/')[0]));
  const ipToRemove = ipMine.filter((r) => !wantedIps.has(String(r['dst-address']).split('/')[0]));
  const ipToAdd = [...wantedIps].filter((ip) => !ipHave.has(ip));

  for (const row of ipToRemove) {
    await conn.write('/ip/hotspot/walled-garden/ip/remove', [`=.id=${idOf(row)}`]);
    await sleep(40);
  }
  for (const ip of ipToAdd) {
    // Not "allow" — the IP-level walled garden speaks the same accept/drop/
    // reject vocabulary as /ip firewall filter, unlike the host-based menu
    // just above it.
    await conn.write('/ip/hotspot/walled-garden/ip/add', [
      `=dst-address=${ip}/32`, '=action=accept', `=comment=${managed('ispHotspot walled garden')}`,
    ]);
    await sleep(40);
  }

  return { allowed: wanted.length };
}

/**
 * A rate-limited user profile for hotspot sessions.
 *
 * RADIUS supplies the per-customer speed, so this only carries what a profile
 * must have regardless: the shared-users limit and the idle timeout. It exists
 * so the hotspot server has a default profile that is ours rather than the
 * built-in one, which we would otherwise be editing on a box we do not own.
 */
export async function ensureHotspotUserProfile(conn, {
  name = 'hs-default', sharedUsers = 1, idleSeconds = 1200, bindMac = true, cookieMinutes = 1440, neverIdle = false,
} = {}) {
  const rows = await conn.write('/ip/hotspot/user/profile/print', []);
  const found = rows.find((p) => p.name === name);
  // Built from total seconds, not assumed to be a whole number of minutes —
  // idleSeconds used to be idleMinutes formatted as `00:${minutes}:00`, which
  // could only ever express whole minutes and produced invalid RouterOS
  // syntax ("00:0.5:00") for anything shorter, like the 30-second timeout
  // this is meant to allow: a used voucher's username frees up for someone
  // else the moment the current holder goes idle, not up to ten minutes
  // later.
  const secs = Math.max(1, Math.round(idleSeconds));
  const hh = String(Math.floor(secs / 3600)).padStart(2, '0');
  const mm = String(Math.floor((secs % 3600) / 60)).padStart(2, '0');
  const ss = String(secs % 60).padStart(2, '0');
  const fields = [
    `=shared-users=${sharedUsers}`,
    // neverIdle: a guest with a running voucher is never dropped for being quiet. Only the bundle's own time or data ends it.
    `=idle-timeout=${neverIdle ? 'none' : `${hh}:${mm}:${ss}`}`,
    '=status-autorefresh=1m',
    // RouterOS's own default is 2 minutes: a phone that has its WiFi asleep for two minutes (screen off, in a pocket, a walk to
    // the shop) is logged out. 10 minutes rides through that; a device that really has gone is still dropped, just later.
    // Five minutes for every profile: a phone that does not answer for that long is taken off the list (and signed straight back in by
    // its MAC when it returns). Idle time is separate and, for vouchers, off (neverIdle above).
    '=keepalive-timeout=5m',
    /**
     * MAC cookie: the device is remembered and logged back in by itself.
     *
     * Without it a guest who pays, then walks out of range or switches WiFi
     * off and on, is met by the login page again and has to find the code they
     * were sent. With it the router recognises the handset and reconnects it
     * for as long as the bundle lasts, which is what somebody who has already
     * paid expects to happen.
     *
     * add-mac-cookie writes the cookie; mac-cookie-timeout is how long it is
     * honoured. Was a flat 30 minutes — long enough for the cheapest bundles
     * but short enough to starve a multi-day bundle of the actual point of
     * the feature. cookieMinutes is scaled by the caller to this profile's
     * own bundle length (capped at 1 day, see hotspotCookieProfile in
     * radius.js), since a cookie-triggered reconnect is not guaranteed to
     * re-run the same Expiration check a fresh login would.
     */
    ...(bindMac ? [`=add-mac-cookie=yes`, `=mac-cookie-timeout=${Math.min(Math.max(Math.round(cookieMinutes), 1), 1440)}m`] : ['=add-mac-cookie=no']),
    `=comment=${managed('ispHotspot user profile')}`,
  ];
  if (found) {
    if (!unchanged(found, fields)) {
      await cmd(conn, 'hotspot user profile', '/ip/hotspot/user/profile/set', [`=.id=${idOf(found)}`, ...fields]);
    }
    return { profile: name, created: false };
  }
  await cmd(conn, 'hotspot user profile', '/ip/hotspot/user/profile/add', [`=name=${name}`, ...fields]);
  return { profile: name, created: true };
}

/**
 * The shared bandwidth pool for one (router, tariff) pair — a contention
 * ratio above 1:1 means several subscribers' own queues nest under this
 * one as children (see ensureContentionMember below), so the SUM of their
 * traffic is capped at this queue's own max-limit, not each of theirs
 * independently.
 *
 * Simple Queue requires a real target even for an entry that only ever
 * exists to be a parent — 0.0.0.0/32 is the standard inert placeholder for
 * that: it matches nothing any real subscriber's traffic could ever be
 * addressed as, so it never competes with a child queue for bandwidth on
 * its own account.
 */
export async function ensureContentionPool(conn, { name, rateDown, rateUp }) {
  const fields = [
    '=target=0.0.0.0/32',
    `=max-limit=${rateUp}k/${rateDown}k`,
    `=comment=${managed('ispContention pool')}`,
  ];
  const rows = await conn.write('/queue/simple/print', [`?name=${name}`]);
  const found = rows[0];
  if (found) {
    if (!unchanged(found, fields)) {
      await cmd(conn, 'contention pool queue', '/queue/simple/set', [`=.id=${idOf(found)}`, ...fields]);
    }
    return { name, created: false };
  }
  await cmd(conn, 'contention pool queue', '/queue/simple/add', [`=name=${name}`, ...fields]);
  return { name, created: true };
}

/**
 * One subscriber's own queue within a contention pool — target is their
 * live PPPoE interface, not an IP: RouterOS names a dynamic PPP session's
 * interface `<pppoe-username>` literally, including the angle brackets,
 * for as long as that session is up. Targeting it directly means this
 * never has to know or track the subscriber's own address at all, and
 * keeps working across an IP change with nothing to resync.
 *
 * max-limit is still this subscriber's own individual ceiling (the same
 * value Mikrotik-Rate-Limit already enforces) — parent is what makes the
 * *group's* combined usage share the pool's single cap, not this queue's
 * own max-limit, which alone would just be a second copy of the RADIUS
 * limit.
 */
export async function ensureContentionMember(conn, { poolName, pppoeUser, rateDown, rateUp, customerName }) {
  const target = `<pppoe-${pppoeUser}>`;
  const fields = [
    `=target=${target}`,
    `=max-limit=${rateUp}k/${rateDown}k`,
    `=parent=${poolName}`,
    // Customer's full name alongside the usual managed-marker, when there is one — a technician
    // looking at Winbox's queue list otherwise sees only the pppoe- login (e.g. "demo1000"), which
    // tells nobody who that actually is without cross-referencing the app. name= itself stays the
    // stable pppoeUser identifier (nothing here relies on it, but keeping it short and plain is
    // still the safer choice for a RouterOS identifier than a full name with spaces would be).
    `=comment=${managed(customerName ? `ispContention member — ${customerName}` : 'ispContention member')}`,
  ];
  const rows = await conn.write('/queue/simple/print', [`?target=${target}`]);
  const found = rows[0];
  if (found) {
    if (!unchanged(found, fields)) {
      await cmd(conn, 'contention member queue', '/queue/simple/set', [`=.id=${idOf(found)}`, ...fields]);
    }
    return { pppoeUser, created: false };
  }
  await cmd(conn, 'contention member queue', '/queue/simple/add', [`=name=${pppoeUser}`, ...fields]);
  return { pppoeUser, created: true };
}

/**
 * Undo ensureContentionMember — a subscriber moved off a contended plan,
 * or their tariff's ratio was edited back down to 1:1. Leaves the pool
 * queue itself in place even if this was its last member: an empty parent
 * queue is harmless, and recreating it the next time someone joins that
 * same tariff is no more work than deleting it now would save.
 */
export async function removeContentionMember(conn, { pppoeUser }) {
  const target = `<pppoe-${pppoeUser}>`;
  const rows = await conn.write('/queue/simple/print', [`?target=${target}`]);
  for (const row of rows) {
    if (isManaged(row)) await cmd(conn, 'remove contention member queue', '/queue/simple/remove', [`=.id=${idOf(row)}`]);
  }
}

/**
 * One Simple Queue per customer, in the layout operators read in Winbox:
 *
 *   name     SiPLMT_US_<pppoe username>
 *   target   the customer's address, /32
 *   max-limit  plan upload/download
 *   comment  the customer's full name — plain, so the queue list reads as a
 *            list of people
 *
 * Ours are recognised by the name prefix, not by the comment tag other managed
 * objects carry: the comment belongs to the customer's name here.
 *
 * This sits beside the Mikrotik-Rate-Limit RADIUS sends at login, which makes
 * RouterOS create its own dynamic queue for the live session. The two agree
 * (same plan rate); this one is the durable, visible, per-customer entry.
 */
export const SUB_QUEUE_PREFIX = 'SiPLMT_US_';

// RouterOS prints 9000k as 9M. Writing it the way it prints lets unchanged()
// see a re-push as a no-op instead of rewriting every queue each time.
const queueRate = (k) => {
  const n = Number(k);
  return n > 0 && n % 1000 === 0 ? `${n / 1000}M` : `${n}k`;
};

const subQueueFields = ({ address, rateDown, rateUp, customerName }) => [
  `=target=${String(address).split('/')[0]}/32`,
  `=max-limit=${queueRate(rateUp)}/${queueRate(rateDown)}`,
  '=parent=none',
  ...(customerName ? [`=comment=${customerName}`] : []),
];

export async function ensureSubscriberQueue(conn, { pppoeUser, address, rateDown, rateUp, customerName }) {
  const name = `${SUB_QUEUE_PREFIX}${pppoeUser}`;
  const fields = subQueueFields({ address, rateDown, rateUp, customerName });
  const found = (await conn.write('/queue/simple/print', [`?name=${name}`]))[0];
  if (found) {
    if (!unchanged(found, fields)) await cmd(conn, 'customer queue', '/queue/simple/set', [`=.id=${idOf(found)}`, ...fields]);
    return { created: false };
  }
  await cmd(conn, 'customer queue', '/queue/simple/add', [`=name=${name}`, ...fields]);
  return { created: true };
}

export async function removeSubscriberQueue(conn, { pppoeUser }) {
  const rows = await conn.write('/queue/simple/print', [`?name=${SUB_QUEUE_PREFIX}${pppoeUser}`]);
  for (const row of rows) {
    if (!isDynamic(row)) await cmd(conn, 'remove customer queue', '/queue/simple/remove', [`=.id=${idOf(row)}`]);
  }
}

/**
 * The whole router in one pass — what Refresh and the two-minute job run.
 *
 * `groups` are the shared tariffs: one parent queue per (speed, contention ratio)
 * whose target is the addresses of every customer in it and whose limit is their
 * combined rate, with each customer's own queue listed under it as a child.
 * `singles` are customers on an uncontended plan, one queue each, no parent.
 * `drop` names customers this system knows should have no queue (expired,
 * suspended, no plan); their queue is removed. A queue in this namespace that
 * matches nothing is counted and left, not deleted, since it may belong to a
 * customer the database has under another router.
 *
 * One read of the whole queue list, then only the writes that would change
 * something, since each write is a round trip over a tunnel. A group's parent is
 * written before its children so a child never names a parent that is not there.
 */
export async function syncQueuePlan(conn, { groups = [], singles = [], drop = [] }) {
  const existing = await conn.write('/queue/simple/print', []);
  const statics = existing.filter((q) => typeof q.name === 'string' && !isDynamic(q));
  const byName = new Map(statics.map((q) => [q.name, q]));
  const out = { added: 0, updated: 0, same: 0, removed: 0, failed: 0, leftover: 0, firstError: null, ok: new Set() };
  const fail = (what, e) => { out.failed += 1; out.firstError ??= `${what}: ${e.message}`; };

  const put = async (name, fields, label) => {
    const found = byName.get(name);
    byName.delete(name);
    try {
      if (!found) {
        await cmd(conn, label, '/queue/simple/add', [`=name=${name}`, ...fields]);
        out.added += 1;
      } else if (!unchanged(found, fields)) {
        await cmd(conn, label, '/queue/simple/set', [`=.id=${idOf(found)}`, ...fields]);
        out.updated += 1;
      } else {
        out.same += 1;
      }
      out.ok.add(name);   // present and correct on the router
      return true;
    } catch (e) {
      fail(name, e);
      return false;
    }
  };
  const remove = async (q) => {
    try {
      await cmd(conn, 'remove queue', '/queue/simple/remove', [`=.id=${idOf(q)}`]);
      out.removed += 1;
    } catch (e) {
      fail(q.name, e);
    }
  };

  // The shapes earlier versions wrote — a pool per plan named contention-<id>, and
  // members named after the username — are ours and are replaced by the groups below.
  for (const q of statics) {
    const c = String(q.comment ?? '');
    const legacyPool = q.name.startsWith('contention-') && isManaged(q);
    const legacyMember = isManaged(q) && c.startsWith('ispContention member') && !q.name.startsWith(SUB_QUEUE_PREFIX);
    if (legacyPool || legacyMember) { byName.delete(q.name); await remove(q); }
  }

  const wantedParents = new Set(groups.map((g) => g.name));
  for (const g of groups) {
    const ok = await put(g.name, [
      `=target=${g.targets.join(',')}`,
      `=max-limit=${queueRate(g.rateUp)}/${queueRate(g.rateDown)}`,
      '=parent=none',
      '=comment=',
    ], 'shared tariff queue');
    if (!ok) continue;
    for (const m of g.members) {
      await put(`${SUB_QUEUE_PREFIX}${m.pppoeUser}`, [
        `=target=${String(m.address).split('/')[0]}/32`,
        `=max-limit=${queueRate(m.rateUp)}/${queueRate(m.rateDown)}`,
        `=parent=${g.name}`,
        `=comment=${m.customerName ?? ''}`,
      ], 'customer queue');
    }
  }

  for (const s of singles) {
    await put(`${SUB_QUEUE_PREFIX}${s.pppoeUser}`, [
      `=target=${String(s.address).split('/')[0]}/32`,
      `=max-limit=${queueRate(s.rateUp)}/${queueRate(s.rateDown)}`,
      '=parent=none',
      ...(s.customerName ? [`=comment=${s.customerName}`] : []),
    ], 'customer queue');
  }

  for (const user of drop) {
    const q = byName.get(`${SUB_QUEUE_PREFIX}${user}`);
    if (!q) continue;
    byName.delete(q.name);
    await remove(q);
  }

  // A shared-tariff queue nobody is in any more.
  for (const q of [...byName.values()]) {
    if (q.name.startsWith(MAIN_TARIFF_PREFIX)) { byName.delete(q.name); await remove(q); }
  }

  out.leftover = [...byName.keys()].filter((n) => n.startsWith(SUB_QUEUE_PREFIX)).length;
  return out;
}

export const MAIN_TARIFF_PREFIX = 'MAIN_TARIFF_';

/** The DNS servers a PPPoE session is told to use when the profile names none. */
export const DEFAULT_PPP_DNS = '8.8.8.8,1.1.1.1';

/** Every entry of the block list except the one this system manages (the expired range): dynamic ones and stray ones. */
export async function dropBlockEntries(conn) {
  const rows = await conn.write('/ip/firewall/address-list/print', ['?list=ispblocking']);
  let removed = 0;
  for (const r of rows) {
    if (isManaged(r)) continue;
    try { await conn.write('/ip/firewall/address-list/remove', [`=.id=${idOf(r)}`]); removed += 1; } catch { /* left; the next Refresh tries again */ }
  }
  return removed;
}

/** The block-list entries a live session put there (dynamic), as { id, address }; the managed expired range is not one of them. */
export async function dynamicBlockEntries(conn) {
  const rows = await conn.write('/ip/firewall/address-list/print', ['?list=ispblocking']);
  return rows.filter((r) => isDynamic(r) && !isManaged(r)).map((r) => ({ id: idOf(r), address: String(r.address ?? '') }));
}

export const removeBlockEntry = (conn, id) => conn.write('/ip/firewall/address-list/remove', [`=.id=${id}`]);

/** Who is connected right now: username -> { id, address }. */
export async function activeSessionsByName(conn) {
  const rows = await conn.write('/ppp/active/print', []);
  return new Map(rows.filter((r) => r.name).map((r) => [String(r.name), { id: idOf(r), address: String(r.address ?? '') }]));
}

export const removeSession = (conn, id) => conn.write('/ppp/active/remove', [`=.id=${id}`]);

/** Block single addresses by hand (a blocked customer that could not be sent back to the expired range). */
export async function addBlockAddresses(conn, addresses) {
  for (const a of addresses) {
    await conn.write('/ip/firewall/address-list/add', ['=list=ispblocking', `=address=${a}`, '=comment=vibelink: blocked, not yet in the expired range']);
  }
}

/**
 * Lets the router answer DNS questions from its customers (/ip dns set allow-remote-requests=yes).
 * A PPPoE customer is usually told to use the router as its DNS server; with this off, names do not
 * resolve and the line is "connected with no internet". Returns 'already', 'enabled' or 'unknown'.
 */
export async function allowDnsRequests(conn) {
  const [d] = await conn.write('/ip/dns/print', []);
  if (!d) return 'unknown';
  if (String(d['allow-remote-requests']) === 'true') return 'already';
  await conn.write('/ip/dns/set', ['=allow-remote-requests=yes']);
  return 'enabled';
}

/**
 * Takes customers who are entitled to service off the block list they are still sitting on.
 *
 * A customer put on the block list while expired gets a dynamic entry on the router for their live session (from the
 * RADIUS attribute or the CoA). Paying and being activated clears the RADIUS side, but the router keeps that entry until
 * the session ends, so the customer stays connected, holds an address and shows online, with no internet. Only dynamic
 * entries for one of the given single addresses are removed; the block on the whole expired range is left alone.
 */
export async function clearBlocksFor(conn, addresses) {
  if (!addresses?.size) return 0;
  const rows = await conn.write('/ip/firewall/address-list/print', ['?list=ispblocking']);
  let removed = 0;
  for (const r of rows) {
    const raw = String(r.address ?? '');
    if (String(r.dynamic) !== 'true' || (raw.includes('/') && !raw.endsWith('/32'))) continue;
    if (!addresses.has(raw.split('/')[0])) continue;
    try { await conn.write('/ip/firewall/address-list/remove', [`=.id=${idOf(r)}`]); removed += 1; } catch { /* the next pass tries again */ }
  }
  return removed;
}

/** Every customer queue's running byte counters ("upload/download" on the router), one entry per queue. */
export async function queueByteCounters(conn) {
  const rows = await conn.write('/queue/simple/print', []);
  return rows
    .filter((q) => typeof q.name === 'string' && q.name.startsWith(SUB_QUEUE_PREFIX))
    .map((q) => {
      const [a, b] = String(q.bytes ?? '').split('/').map((n) => Number(n));
      return { name: q.name, user: q.name.slice(SUB_QUEUE_PREFIX.length), up: Number.isFinite(a) ? a : 0, down: Number.isFinite(b) ? b : 0 };
    });
}

/**
 * One customer's queue counters, and their shared tariff's when they sit under one.
 * Bytes are since the queue was written (or the router last restarted); rate is
 * bits per second right now. Both are "upload/download" on the router.
 */
export async function subscriberQueueTraffic(conn, pppoeUser) {
  const pair = (v) => {
    const [a, b] = String(v ?? '').split('/').map((n) => Number(n));
    return { up: Number.isFinite(a) ? a : 0, down: Number.isFinite(b) ? b : 0 };
  };
  const view = (q) => ({ name: q.name, limit: q['max-limit'] ?? null, bytes: pair(q.bytes), rate: pair(q.rate), dropped: pair(q.dropped) });
  const q = (await conn.write('/queue/simple/print', [`?name=${SUB_QUEUE_PREFIX}${pppoeUser}`]))[0];
  if (!q) return { found: false };
  const out = { found: true, ...view(q), target: q.target ?? null, parent: null };
  if (q.parent && q.parent !== 'none') {
    const p = (await conn.write('/queue/simple/print', [`?name=${q.parent}`]))[0];
    if (p) out.parent = view(p);
  }
  return out;
}

/**
 * One PPP profile per customer, named like their queue (SiPLMT_US_<username>), whose
 * parent-queue is that queue. A session that dials in on it gets RouterOS's own
 * dynamic queue (`<pppoe-username>`, holding the speed RADIUS sends) placed UNDER
 * the customer's static queue, so a packet is counted in both: the dynamic queue
 * shows this customer's live traffic, the static queue above it the same traffic,
 * and the shared tariff above that the whole group's.
 *
 * `wanted` is the profile names to have; the rest of the SiPLMT_US_ profiles are
 * removed (a profile in use by a live session refuses, and is left). Returns the
 * names that exist afterwards, so RADIUS is only told to use a profile that is
 * really there — naming one that is missing rejects the login outright.
 */
export async function syncCustomerProfiles(conn, { wanted, gateway }) {
  const existing = await conn.write('/ppp/profile/print', []);
  const byName = new Map(existing
    .filter((p) => typeof p.name === 'string' && p.name.startsWith(SUB_QUEUE_PREFIX))
    .map((p) => [p.name, p]));
  const out = { added: 0, updated: 0, same: 0, removed: 0, failed: 0, firstError: null, ok: new Set() };

  for (const name of wanted) {
    const found = byName.get(name);
    byName.delete(name);
    const fields = [
      `=local-address=${gateway}`,
      `=parent-queue=${name}`,
      '=use-compression=no',
      '=use-encryption=no',
      '=only-one=yes',
    ];
    try {
      if (!found) {
        await cmd(conn, 'customer profile', '/ppp/profile/add', [`=name=${name}`, ...fields]);
        out.added += 1;
      } else if (!unchanged(found, fields)) {
        await cmd(conn, 'customer profile', '/ppp/profile/set', [`=.id=${idOf(found)}`, ...fields]);
        out.updated += 1;
      } else {
        out.same += 1;
      }
      out.ok.add(name);
    } catch (e) {
      out.failed += 1;
      out.firstError ??= `${name}: ${e.message}`;
    }
  }

  for (const p of byName.values()) {
    try {
      await cmd(conn, 'remove customer profile', '/ppp/profile/remove', [`=.id=${idOf(p)}`]);
      out.removed += 1;
    } catch { /* in use by a live session: left until it ends */ }
  }
  return out;
}

/**
 * Empty the Simple Queue list: what Refresh does before writing it fresh.
 *
 * Simple queues only — not the queue tree, interface queues or queue types —
 * and not dynamic ones, which the router owns and refuses to remove. Ids go in
 * batches of one call each; a batch the router will not take falls back to one
 * at a time so a single stubborn entry cannot leave the rest behind.
 */
export async function wipeSimpleQueues(conn) {
  const rows = await conn.write('/queue/simple/print', []);
  const ids = rows.filter((q) => !isDynamic(q)).map(idOf).filter(Boolean);
  let removed = 0;
  for (let i = 0; i < ids.length; i += 40) {
    const batch = ids.slice(i, i + 40);
    try {
      await cmd(conn, 'clear queues', '/queue/simple/remove', [`=.id=${batch.join(',')}`]);
      removed += batch.length;
    } catch {
      for (const id of batch) {
        try { await cmd(conn, 'clear queue', '/queue/simple/remove', [`=.id=${id}`]); removed += 1; } catch { /* left */ }
      }
    }
  }
  return removed;
}

/**
 * Re-applies just the billing-failover script/scheduler over the API — for
 * a router that already has WireGuard/OVPN set up and only needs the
 * failover logic itself refreshed (a staleAfter tuning change, say), with
 * no reason to touch tunnel keys at all. wireguard.js's failoverScript()
 * covers this same content for a fresh onboarding, where an operator
 * pastes a whole setup script by hand; this is the same script, applied
 * directly through the API connection this project already holds to every
 * onboarded router, so a fix to the shared logic can reach production
 * without asking anyone to paste anything anywhere.
 */
export async function pushFailoverScript(conn, { staleAfter = '240s' } = {}) {
  // The script references billing-ovpn by name — meaningless, possibly a
  // hard RouterOS error on the `find where name=billing-ovpn` with nothing
  // to match, for a router onboarded without OVPN failover at all. Skip
  // rather than push logic that assumes an interface this router doesn't
  // have.
  const ovpn = await conn.write('/interface/ovpn-client/print', ['?name=billing-ovpn']);
  if (!ovpn.length) return { skipped: 'no billing-ovpn interface — failover was never set up here' };

  const { failoverScriptSource } = await import('./wireguard.js');
  const source = failoverScriptSource({ staleAfter });

  const scripts = await conn.write('/system/script/print', ['?name=billing-failover']);
  for (const s of scripts) {
    await cmd(conn, 'remove old billing-failover script', '/system/script/remove', [`=.id=${idOf(s)}`]);
  }
  await cmd(conn, 'add billing-failover script', '/system/script/add', [
    '=name=billing-failover', '=policy=read,write,test', `=source=${source}`,
  ]);

  const scheds = await conn.write('/system/scheduler/print', ['?name=billing-failover-check']);
  for (const s of scheds) {
    await cmd(conn, 'remove old billing-failover-check scheduler', '/system/scheduler/remove', [`=.id=${idOf(s)}`]);
  }
  await cmd(conn, 'add billing-failover-check scheduler', '/system/scheduler/add', [
    '=name=billing-failover-check', '=interval=2m', '=on-event=billing-failover',
  ]);
  return { updated: true };
}

/**
 * Stop one paid session being shared with the whole building.
 *
 * Packets leaving towards the guest LAN get TTL 1. A phone that has paid can use
 * them; the moment someone routes them onward — a tethered hotspot, a second
 * router — the TTL hits zero and the packet dies. This is the standard trick
 * because it needs nothing on the client and cannot be turned off from there.
 *
 * shared-users on the profile is the other half: TTL stops re-routing, the
 * profile stops the same code being used on several devices directly.
 *
 * Note this is not absolute. A determined user can rewrite TTL on their own
 * router, so treat it as a deterrent rather than enforcement.
 */
/** The tenant allows hotspot sharing (Hotspot settings): take our anti-sharing TTL rule off, wherever it sits. Leaves anyone else's rules alone. */
export async function removeAntiSharing(conn) {
  const rules = await conn.write('/ip/firewall/mangle/print', []);
  const mine = rules.filter((r) => isManaged(r) && String(r.comment).includes('ispHotspot anti-sharing'));
  for (const r of mine) await conn.write('/ip/firewall/mangle/remove', [`=.id=${idOf(r)}`]);
  return { removed: mine.length };
}

export async function applyAntiSharing(conn, { bridge = 'bridge-lan' } = {}) {
  const rules = await conn.write('/ip/firewall/mangle/print', []);
  const mine = rules.filter((r) => isManaged(r)
    && String(r.chain) === 'postrouting' && String(r['out-interface']) === bridge);

  const fields = [
    '=chain=postrouting',
    `=out-interface=${bridge}`,
    '=action=change-ttl',
    '=new-ttl=set:1',
    `=comment=${managed('ispHotspot anti-sharing')}`,
  ];
  if (mine.length) {
    if (!unchanged(mine[0], fields)) {
      await cmd(conn, 'anti-sharing rule', '/ip/firewall/mangle/set', [`=.id=${idOf(mine[0])}`, ...fields]);
    }
    // Duplicates would each rewrite the TTL; harmless but they accumulate on
    // every run and make the firewall unreadable.
    for (const dupe of mine.slice(1)) {
      await conn.write('/ip/firewall/mangle/remove', [`=.id=${idOf(dupe)}`]);
    }
    return { created: false, removed: mine.length - 1 };
  }
  await conn.write('/ip/firewall/mangle/add', fields);
  return { created: true, removed: 0 };
}

/**
 * Replace the router's captive-portal page with the tenant's own.
 *
 * The RouterOS API cannot upload a file — there is no command that carries
 * content — so the router is told to fetch it instead. /tool/fetch pulls the
 * page from the tenant's subdomain over HTTPS and writes it into the hotspot
 * directory, replacing MikroTik's stock login.html.
 *
 * Only login.html is replaced. The stock directory also holds error, status and
 * logout pages; overwriting the whole directory would mean shipping all of them
 * and getting every RouterOS-version quirk right, and a missing one breaks the
 * hotspot outright.
 *
 * The router needs to reach the internet for this. It has a default route (the
 * management tunnel rides over it), and the walled garden is irrelevant here
 * because the router is not a hotspot client of itself.
 */
/**
 * MikroTik's own default hotspot skin.
 *
 * Documented to be auto-extracted into the html-directory the moment a
 * hotspot server profile is first created — confirmed live not to be
 * reliable in practice: a router that went through a factory reset and was
 * reprovisioned entirely through this platform's API ended up with nothing
 * in its hotspot directory except the login.html pushHotspotPage writes,
 * and none of the other stock files RouterOS's own hotspot engine needs for
 * its general request-handling flow. redirect.html is the critical one —
 * it is the template RouterOS renders the actual "send this unauthenticated
 * request to the login page" response from — but its absence is invisible
 * until an actual guest device tries to connect: the one path that keeps
 * working regardless (a literal request for /login, which serves login.html
 * directly, a hardcoded lookup with no template involved) is also the one
 * path nobody's browser ever actually requests on its own.
 *
 * Sourced from a public unmodified backup of MikroTik's own bundled files
 * rather than reinventing RouterOS's proprietary "$(link-redirect)" template
 * syntax. login.html is deliberately excluded from this list — that one is
 * always the tenant's own (pushHotspotPage), never this stock copy.
 */
const STOCK_SKIN_BASE = 'https://raw.githubusercontent.com/RanggaBS/mikrotik-hotspot-default/main/hotspot';
const STOCK_SKIN_FILES = [
  'alogin.html', 'error.html', 'logout.html', 'radvert.html', 'redirect.html',
  'rlogin.html', 'status.html', 'favicon.ico', 'md5.js', 'errors.txt',
  'css/style.css',
  'img/password.svg', 'img/user.svg',
  'xml/alogin.html', 'xml/error.html', 'xml/flogout.html', 'xml/login.html',
  'xml/logout.html', 'xml/rlogin.html', 'xml/WISPAccessGatewayParam.xsd',
];

/**
 * Fetch whichever of the stock skin files are missing from `dir` — cheap to
 * call on every push, since an already-complete skin costs one /file/print
 * per file and no fetches at all. Best-effort per file: a cosmetic asset
 * (css/img/xml) failing to download must never stop redirect.html or
 * error.html — the ones that actually matter — from being tried right after it.
 */
export async function ensureHotspotSkin(conn, { dir = 'hotspot' } = {}) {
  const restored = [];
  for (const rel of STOCK_SKIN_FILES) {
    const dst = `${dir}/${rel}`;
    const found = await conn.write('/file/print', [`?name=${dst}`]);
    if (Number(found[0]?.size ?? 0) > 0) continue;
    try {
      await cmd(conn, `fetch stock ${rel}`, '/tool/fetch', [
        `=url=${STOCK_SKIN_BASE}/${rel}`,
        `=dst-path=${dst}`,
        '=check-certificate=no',
        '=mode=https',
      ]);
      restored.push(rel);
    } catch (e) {
      console.warn(`ensureHotspotSkin: could not fetch ${rel}`, e.message);
    }
  }
  return { restored };
}

/**
 * Which login page a router is serving, read back from the router itself. The page carries "vibelink-hotspot-login v<N>" in its first
 * lines, so the first few hundred bytes RouterOS shows of the file are enough. A router that has not been sent the page since it last
 * changed keeps serving the old one, and guests on it miss whatever the newer page added.
 * state: current | old | stock (not ours) | missing | unknown (could not read the file's start)
 */
export async function loginPageInfo(conn, expected) {
  const servers = await conn.write('/ip/hotspot/print', []);
  const dirs = new Set();
  for (const s of servers) {
    const profiles = s.profile ? await conn.write('/ip/hotspot/profile/print', [`?name=${s.profile}`]) : [];
    dirs.add(String(profiles[0]?.['html-directory'] ?? 'hotspot').replace(/\/+$/, ''));
  }
  if (!dirs.size) dirs.add('hotspot');
  let worst = { state: 'current', version: expected, dir: null };
  const rank = { current: 0, unknown: 1, old: 2, stock: 3, missing: 4 };
  for (const dir of dirs) {
    const f = (await conn.write('/file/print', [`?name=${dir}/login.html`]))[0];
    const size = Number(f?.size ?? 0);
    let one;
    if (!f || !size) one = { state: 'missing', version: null };
    else {
      const text = String(f.contents ?? '');
      if (!text) one = { state: 'unknown', version: null };
      else if (!text.includes('vibelink-hotspot-login')) one = { state: 'stock', version: null };
      else {
        const m = /vibelink-hotspot-login v(\d+)/.exec(text);
        const version = m ? Number(m[1]) : 0;
        one = { state: version >= expected ? 'current' : 'old', version, hash: /h:([0-9a-f]{10})/.exec(text)?.[1] ?? null };
      }
    }
    if (rank[one.state] > rank[worst.state]) worst = { ...one, dir };
  }
  return worst;
}

export async function pushHotspotPage(conn, { url, bridge }) {
  if (!/^https?:\/\//i.test(String(url ?? ''))) {
    throw new Error(`"${url}" is not a usable URL for the hotspot page.`);
  }

  /**
   * Write where the router actually reads from.
   *
   * This used to write to "hotspot/" on the assumption that every hotspot uses
   * the default directory. A profile can point html-directory anywhere, and
   * RouterOS 7 ships some builds pointing at "hotspot" while others use
   * "flash/hotspot" — so the file landed somewhere real, the push reported
   * success, and the guest carried on seeing MikroTik's stock page. Ask the
   * profile the server is actually using instead of assuming.
   */
  // Ask RouterOS to filter by interface — comparing the printed value fails,
  // because it is returned as an id. Falling back to the only hotspot on the
  // box when the filter finds nothing, which is the common case.
  const servers = bridge
    ? [...(await conn.write('/ip/hotspot/print', [`?interface=${bridge}`])),
       ...(await conn.write('/ip/hotspot/print', []))]
    : await conn.write('/ip/hotspot/print', []);
  const server = servers[0];
  let dir = 'hotspot';
  if (server?.profile) {
    const profiles = await conn.write('/ip/hotspot/profile/print', [`?name=${server.profile}`]);
    dir = String(profiles[0]?.['html-directory'] ?? 'hotspot').replace(/\/+$/, '');
  }

  // Before login.html: a stock file this fetches is never allowed to
  // overwrite the tenant's own page, but the tenant's page overwriting a
  // freshly-restored stock login.html (the one file both sets touch) the
  // other way round is exactly what's supposed to happen.
  await ensureHotspotSkin(conn, { dir }).catch((e) => console.warn('ensureHotspotSkin failed', e.message));

  const dst = `${dir}/login.html`;
  await cmd(conn, 'fetch login page', '/tool/fetch', [
    `=url=${url}`,
    `=dst-path=${dst}`,
    // check-certificate=no because a tenant may still be on a self-signed or
    // freshly-issued certificate, and a captive portal that refuses to install
    // over a certificate detail is worse than one that installs.
    '=check-certificate=no',
    '=mode=https',
  ]);

  // Confirm it landed and is not a truncated or empty download. RouterOS reports
  // a failed fetch as an error, but a proxy or a redirect to a login page can
  // produce a file that exists and is useless.
  const files = await conn.write('/file/print', [`?name=${dst}`]);
  const size = Number(files[0]?.size ?? 0);
  if (!size) throw new Error(`The page downloaded to ${dst} but is empty.`);

  return { bytes: size, path: dst };
}

/**
 * Physical ports worth offering as LAN members.
 *
 * Excludes the tunnel we arrived on, anything already enslaved to a bridge, and
 * the bridges themselves — offering those would let someone cut the connection
 * this very request is travelling over.
 */
export async function lanCandidates(conn) {
  const all = await conn.write('/interface/print', []);
  // So the picker can say which port must not be ticked, instead of asking the
  // operator to know. ensureBridge refuses these outright; this is the warning
  // that arrives before the mistake rather than after it.
  const uplinks = await uplinkPorts(conn);

  // Which bridge each port is already in, resolved to a name. RouterOS 7 reports
  // the bridge as an internal id here too, and "in *11" means nothing to the
  // person choosing ports — showing it as "in bridge-lan" is the difference
  // between understanding the current state and guessing at it.
  const bridgeRows = await conn.write('/interface/bridge/print', []);
  const nameById = new Map(bridgeRows.map((b) => [idOf(b), b.name]));
  const members = await conn.write('/interface/bridge/port/print', []);
  const bridgeOf = new Map(
    members.map((m) => [m.interface, nameById.get(m.bridge) ?? m.bridge]));

  return all
    .filter((i) => ['ether', 'wlan', 'sfp'].includes(String(i.type ?? '').split('-')[0]))
    .filter((i) => i.name !== 'billing-ovpn' && !i['slave'])
    .map((i) => ({
      name: i.name,
      type: i.type,
      running: i.running === 'true',
      comment: i.comment ?? null,
      bridge: bridgeOf.get(i.name) ?? null,
      uplink: uplinks.get(i.name) ?? null,
    }));
}

/**
 * Throughput on every port, right now.
 *
 * `once` matters: without it monitor-traffic streams until the socket closes,
 * and this library resolves on the first reply anyway — leaving the router
 * talking to nobody and the command never finishing.
 *
 * Rates come from the router's own counters rather than being derived from byte
 * totals here. Two samples a few seconds apart would need state we do not keep,
 * and would report nonsense whenever a counter wraps or a port is reset.
 */
export async function portTraffic(conn) {
  const interfaces = await conn.write('/interface/print', []);
  const names = interfaces
    .filter((i) => ['ether', 'wlan', 'sfp', 'bridge'].includes(String(i.type ?? '').split('-')[0]))
    .map((i) => i.name);
  if (!names.length) return [];

  // One call for every port. Asking per interface is a round trip each over a
  // tunnel that may be on a rural link, and a dozen of those is a visible pause.
  const rows = await conn.write('/interface/monitor-traffic', [
    `=interface=${names.join(',')}`,
    '=once=',
  ]);

  const byName = new Map(interfaces.map((i) => [i.name, i]));
  return rows.map((r) => {
    const iface = byName.get(r.name) ?? {};
    return {
      name: r.name,
      type: iface.type ?? null,
      running: iface.running === 'true',
      disabled: iface.disabled === 'true',
      // bits per second, as RouterOS reports them
      rxBps: Number(r['rx-bits-per-second'] ?? 0),
      txBps: Number(r['tx-bits-per-second'] ?? 0),
      rxPps: Number(r['rx-packets-per-second'] ?? 0),
      txPps: Number(r['tx-packets-per-second'] ?? 0),
    };
  });
}

/**
 * Live throughput for one PPPoE subscriber's own session, right now.
 *
 * RouterOS names a PPPoE session's dynamic interface literally
 * "<pppoe-USERNAME>" (angle brackets included) — the same interface a
 * per-user simple queue already targets elsewhere in this file, so this is
 * exactly what "how fast is this customer going right now" means on the
 * router itself. Throws if the interface does not exist — a subscriber with
 * no active session has nothing to monitor, and the caller is expected to
 * turn that into "not currently connected" rather than a raw error.
 */
export async function subscriberTraffic(conn, pppoeUser) {
  const rows = await conn.write('/interface/monitor-traffic', [
    `=interface=<pppoe-${pppoeUser}>`,
    '=once=',
  ]);
  const r = rows[0];
  if (!r) return null;
  // This is the router's own end of the session, so RouterOS reports rx/tx
  // from ITS point of view, the opposite of how the customer's own device
  // would label the same traffic: tx is what the router sends OUT to them
  // (their download), rx is what it receives FROM them (their upload). Named
  // down/up here, already correctly mapped, so nothing downstream has to
  // re-derive the direction or risk getting it backwards — as the caller
  // briefly did, showing every customer's download as "upload" and back.
  // How long this session has been up and what it has moved since it started. Best-effort: the speed above is the
  // point of the call, so a router that will not answer either of these still returns it.
  let uptimeSec = null;
  let downBytes = null;
  let upBytes = null;
  try {
    const [active] = await conn.write('/ppp/active/print', [`?name=${pppoeUser}`]);
    uptimeSec = parseRosDuration(active?.uptime);
  } catch { /* leave null */ }
  try {
    const [ifc] = await conn.write('/interface/print', ['=stats=', `?name=<pppoe-${pppoeUser}>`]);
    // Same direction rule as above: tx is what the router sent to the customer (their download).
    if (ifc) { downBytes = Number(ifc['tx-byte'] ?? 0); upBytes = Number(ifc['rx-byte'] ?? 0); }
  } catch { /* leave null */ }
  return {
    downKbps: Math.round(Number(r['tx-bits-per-second'] ?? 0) / 1000),
    upKbps: Math.round(Number(r['rx-bits-per-second'] ?? 0) / 1000),
    uptimeSec, downBytes, upBytes,
  };
}

/**
 * Every PPPoE session on the router with what it has moved so far: user, address, how long it has been up, and the
 * byte counters of its interface (tx is what the router sent to the customer, i.e. their download).
 * One pass for the whole router, so the "online but no internet" check does not ask once per customer.
 */
export async function pppoeSessionCounters(conn) {
  const active = await conn.write('/ppp/active/print', ['?service=pppoe']);
  const ifaces = await conn.write('/interface/print', ['=stats=', '?type=pppoe-in']).catch(() => []);
  const byName = new Map(ifaces.map((i) => [i.name, i]));
  return active.filter((a) => a.name).map((a) => {
    const i = byName.get(`<pppoe-${a.name}>`);
    return {
      user: a.name,
      address: a.address ?? null,
      uptimeSec: parseRosDuration(a.uptime),
      rx: i && i['rx-byte'] != null ? Number(i['rx-byte']) : null,
      tx: i && i['tx-byte'] != null ? Number(i['tx-byte']) : null,
    };
  });
}

/**
 * "Why is this customer online with no internet?" from the router's side: is the session really up, does the
 * customer's device answer the router, is anything moving, and can the router itself reach the internet. The caller
 * turns the raw answers into plain-language findings.
 */
export async function diagnoseLine(conn, pppoeUser) {
  const [active] = await conn.write('/ppp/active/print', [`?name=${pppoeUser}`]);
  if (!active) return { session: null };
  const traffic = await subscriberTraffic(conn, pppoeUser).catch(() => null);
  const ping = active.address ? await pingHost(conn, active.address, 3).catch(() => null) : null;
  const uplink = await pingHost(conn, '8.8.8.8', 2).catch(() => null);
  return {
    session: { address: active.address ?? null, uptimeSec: parseRosDuration(active.uptime), callerId: active['caller-id'] ?? null },
    traffic, ping, uplink,
  };
}

/** RouterOS durations ("1w2d3h4m5s", "3h20m") in seconds, or null when absent. */
function parseRosDuration(s) {
  if (!s) return null;
  const units = { w: 604800, d: 86400, h: 3600, m: 60, s: 1 };
  let total = 0;
  let any = false;
  for (const [, n, u] of String(s).matchAll(/(\d+)([wdhms])/g)) { total += Number(n) * units[u]; any = true; }
  return any ? total : null;
}

/**
 * Read the PPPoE accounts already on the router.
 *
 * An ISP moving onto this platform has their whole customer list in
 * /ppp/secret, and retyping several hundred of them is the reason migrations
 * stall. Passwords come back in clear over the API, which is how RouterOS
 * stores them — that is exactly why this is worth importing rather than asking
 * anyone to read them out.
 */
export async function pppSecrets(conn) {
  const rows = await conn.write('/ppp/secret/print', []);
  return rows.map((r) => ({
    name: r.name,
    password: r.password ?? null,
    profile: r.profile ?? null,
    service: r.service ?? null,
    // A per-secret address is the router's own IP assignment, which becomes
    // Framed-IP-Address once the customer is billed from here.
    remoteAddress: r['remote-address'] ?? null,
    comment: r.comment ?? null,
    callerId: String(r['caller-id'] ?? '').trim().toUpperCase() || null,   // a MAC the secret is already pinned to
    disabled: r.disabled === 'true',
  })).filter((r) => r.name);
}

/** PPP profiles by name, with their rate-limit ("rx/tx"), so a secret's package can be told from its profile. */
export async function pppProfiles(conn) {
  try {
    const rows = await conn.write('/ppp/profile/print', []);
    return new Map(rows.map((p) => [p.name, { rateLimit: String(p['rate-limit'] ?? '').trim() || null }]));
  } catch {
    return new Map();
  }
}

/** Bridges already on the box, so we can offer to reuse one. */
export async function bridges(conn) {
  const rows = await conn.write('/interface/bridge/print', []);
  return rows.map((b) => ({ name: b.name, comment: b.comment ?? null }));
}

/**
 * Put the chosen ports into one bridge — the LAN subscribers plug into.
 *
 * Ports already in another bridge are left alone rather than moved: taking a port
 * out from under an existing configuration is how you cut off a working site.
 */
/**
 * The ports the router's own connection depends on.
 *
 * Enslaving one of these to a bridge is the single most destructive thing this
 * code can do. The port stops carrying its own IP the moment it becomes a
 * bridge member, so the uplink dies, the tunnel dies with it, and the command
 * that did it never gets an answer — the push reports a timeout at the bridge
 * step and the router is off the air. No later push can undo it, because there
 * is nothing left to push through: it is a drive to the site.
 *
 * Two signals, both read from the router rather than assumed. The default route
 * says where the internet actually is. A DHCP client says the port is being
 * given an address by an upstream network, which is the usual arrangement on a
 * board whose WAN is not the one the manual suggests.
 *
 * Interfaces come back as internal ids in these menus, so they are resolved to
 * names before comparing — the mistake that has caused this class of bug here
 * repeatedly.
 */
export async function uplinkPorts(conn, ifaces = null) {
  const reasons = new Map();
  const all = ifaces ?? (await conn.write('/interface/print', []));
  const byId = new Map(all.map((i) => [idOf(i), i.name]));
  const resolve = (ref) => byId.get(String(ref)) ?? String(ref ?? '');

  const wan = await wanInterface(conn, new Set(all.map((i) => i.name)));
  if (wan) reasons.set(wan, 'your internet arrives on it — it carries the default route');

  for (const c of await conn.write('/ip/dhcp-client/print', [])) {
    const name = resolve(c.interface);
    if (name && !reasons.has(name)) {
      reasons.set(name, 'it takes its address from an upstream network (it has a DHCP client)');
    }
  }

  /**
   * The port underneath the uplink, not only the uplink itself.
   *
   * A router whose internet arrives over PPPoE has its default route on
   * "pppoe-out1", which is not a port anyone can tick — but that client runs on
   * ether1, and bridging ether1 kills it just as surely. Checking only the
   * route's own interface therefore declared the real uplink safe. The same
   * applies to a board fed by a wireless link in station mode, which is a
   * common arrangement at a tower site.
   */
  for (const c of await conn.write('/interface/pppoe-client/print', [])) {
    const name = resolve(c.interface);
    if (name && !reasons.has(name)) {
      reasons.set(name, `your internet arrives over the PPPoE client ${c.name ?? ''} running on it`.replace('  ', ' '));
    }
  }
  try {
    for (const w of await conn.write('/interface/wireless/print', [])) {
      if (!/station/i.test(String(w.mode ?? ''))) continue;
      const name = String(w.name ?? '');
      if (name && !reasons.has(name)) {
        reasons.set(name, 'it is a wireless station, so it is how this router reaches the network');
      }
    }
  } catch {
    // No wireless package, or a board with no radio. Not an error.
  }
  return reasons;
}

export async function ensureBridge(conn, { name = 'bridge-lan', ports = [] }) {
  /**
   * One fetch of the interface list and one of the bridge list, not three of
   * the latter.
   *
   * This used to print /interface/bridge three times — once to check the
   * bridge existed, again after possibly creating it to get its id, a third
   * time unfiltered to build the id→name table — plus /interface/bridge/port
   * twice with no write between the two calls, plus /interface/print again
   * inside uplinkPorts and again inside wanInterface underneath it. On a rural
   * tunnel where each round trip is a second or more, that was enough on its
   * own to blow the 20s step budget: the push failed with "bridge: no reply
   * after 20s" on a router that was answering everything asked of it, just not
   * fast enough to answer it twelve times.
   *
   * ifaces is threaded into uplinkPorts below so it does not fetch its own
   * copy, and wanInterface inside that receives the same list rather than
   * asking a third time.
   */
  const ifaces = await conn.write('/interface/print', []);
  const bridges = await conn.write('/interface/bridge/print', []);
  const existing = bridges.find((b) => b.name === name);
  if (!existing) {
    await cmd(conn, 'create bridge', '/interface/bridge/add', [`=name=${name}`, `=comment=${managed('ispLan bridge')}`]);
    bridges.push({ '.id': undefined, name });   // placeholder; re-read below only if needed
  }

  // Re-read only when we just created it — the id from the print above cannot
  // be known until the add has happened.
  const self = existing ?? (await conn.write('/interface/bridge/print', [`?name=${name}`]))[0];
  const selfId = idOf(self);

  // A bridge port's `bridge` field comes back as the bridge's internal id
  // ("*11") on RouterOS 7, not its name. Comparing against the name alone
  // therefore matched nothing, so ports that were already in our own bridge
  // were reported as belonging to some other bridge called "*11" and skipped.
  // The push then built the PPPoE server and hotspot on a bridge it believed
  // was empty — configuration that applies cleanly and serves nobody.
  //
  // Names are still accepted: older RouterOS does return them.
  const isOurs = (m) => m.bridge === name || (selfId && m.bridge === selfId);

  // Resolve ids to names so "already in ether-lan" is readable rather than
  // "already in *11", which tells an operator nothing they can act on.
  const nameById = new Map(bridges.filter((b) => b['.id']).map((b) => [idOf(b), b.name]));
  const label = (ref) => nameById.get(ref) ?? ref;

  const members = await conn.write('/interface/bridge/port/print', []);
  const already = new Set(members.filter(isOurs).map((m) => m.interface));
  const elsewhere = new Map(
    members.filter((m) => !isOurs(m)).map((m) => [m.interface, label(m.bridge)]));

  /**
   * Refuse the uplink before touching anything.
   *
   * Checked up front rather than per port: half a bridge and a router off the
   * air is worse than no bridge at all, and the operator can untick one box far
   * more easily than they can drive to the site.
   *
   * A warning on the screen was not enough. It said "do not tick the port your
   * internet comes in on", which assumes the operator knows which that is — and
   * the router does know, so it should be the one answering.
   */
  const protectedPorts = await uplinkPorts(conn, ifaces);
  const fatal = ports.filter((p) => protectedPorts.has(p));
  if (fatal.length) {
    const list = fatal.map((p) => `${p} (${protectedPorts.get(p)})`).join('; ');
    throw new Error(
      `Refusing to bridge ${list}. Adding that to ${name} would take this router off the `
      + 'network the moment it applied, and it could only be recovered on site. Untick it and '
      + 'choose the ports your customers are on.');
  }

  /**
   * And the ports already in the bridge, which is the harder case.
   *
   * Refusing to *add* the uplink does nothing about a bridge that already
   * contains it — put there by hand, or by this code before the check existed.
   * Everything built on such a bridge afterwards lands on the uplink: the
   * gateway address, the DHCP server, the hotspot. Each of those is a command
   * that can cut the router's own connection, which is exactly the failure
   * being seen — a push that stops dead at the first write against the bridge,
   * with no answer and no explanation.
   *
   * So the bridge is not usable at all while the uplink is in it, and saying so
   * is far better than building on it and losing the site.
   *
   * Reuses `members` from above rather than printing again: nothing has been
   * written to the router between the two checks, so a second read would
   * answer with the identical rows at the cost of one more round trip.
   */
  const inBridge = members.filter(isOurs).map((m) => m.interface);
  const poisoned = inBridge.filter((iface) => protectedPorts.has(iface));
  if (poisoned.length) {
    const list = poisoned.map((iface) => `${iface} (${protectedPorts.get(iface)})`).join('; ');
    throw new Error(
      `${name} already contains ${list}. Anything built on this bridge would be built on the `
      + `port carrying this router's internet, which is what has been cutting the tunnel `
      + `mid-push. Remove it first — on the router: /interface bridge port remove `
      + `[find interface=${poisoned[0]}] — then run this again.`);
  }

  const added = [];
  const skipped = [];
  for (const port of ports) {
    if (already.has(port)) continue;
    if (elsewhere.has(port)) { skipped.push(`${port} (already in ${elsewhere.get(port)})`); continue; }
    try {
      await conn.write('/interface/bridge/port/add', [
        `=bridge=${name}`, `=interface=${port}`, `=comment=${managed('ispLan bridge port')}`,
      ]);
    } catch (e) {
      // Name the port. Enslaving one is the step most likely to cut the very
      // connection carrying the request: if the port is the uplink, or if
      // bridging it to another already-bridged port closes a loop, the tunnel
      // drops mid-command and every later step reports a bare timeout. Knowing
      // which port did it is the difference between a one-tick fix and
      // bisecting the list by hand.
      e.step = e.step ?? `bridge port ${port}`;
      throw e;
    }
    added.push(port);
  }
  return { bridge: name, added, skipped };
}

/**
 * The PPPoE server itself, plus the address pool and profile it hands out.
 *
 * Speeds are deliberately absent from the profile: they come from RADIUS per
 * subscriber, and a rate limit set here would override the plan for everyone.
 */
/**
 * The PPPoE server, with no address pool of its own.
 *
 * Addresses come from here, not from the router: RADIUS sends
 * Framed-IP-Address with every login, so the system knows which customer holds
 * which address and can say so on the Clients page. A pool on the router hands
 * out addresses nothing here has recorded, which is how a customer ends up on
 * an address the operator cannot look up — and how two routers can hand the
 * same address to different people.
 *
 * The profile therefore sets local-address only. remote-address is deliberately
 * left empty so the router waits to be told.
 */
export async function applyPppoeServer(conn, {
  bridge = 'bridge-lan',
  gateway = null,
  profileName = 'vibelink-pppoe',
  serviceName = 'vibelink',
  natSubnet = null,
} = {}) {
  // No /ip/pool for PPPoE. Any pool we created on an earlier version is removed,
  // so the router cannot fall back to handing out addresses of its own.
  for (const stale of await conn.write('/ip/pool/print', ['?name=vibelink-pppoe'])) {
    await cmd(conn, 'remove the old PPPoE pool', '/ip/pool/remove', [`=.id=${idOf(stale)}`]);
  }

  /**
   * No address is ever added to the bridge for this, on purpose — agreed
   * explicitly, not merely never gotten around to. `gateway` still feeds
   * local-address on the PPP profile below, which is a value PPP hands each
   * dialling client during negotiation, not a real interface address; RouterOS
   * has never required one to exist for that to work. This used to also add
   * `${gateway}/24` to the bridge itself, hardcoded to /24 regardless of the
   * Networks pool's actual prefix — a /20 pool got a /24 address sitting on
   * top of it, wrong range, wrong mask, visible on the router as an address
   * nobody configured and nothing asked for. The range subscribers actually
   * get comes entirely from the pool configured under Networks (see natSubnet
   * below); this step never touches the router's own addressing.
   *
   * The cleanup runs unconditionally, not only when gateway is absent, so a
   * router still carrying one from before this changed gets it removed the
   * next time this runs, rather than left stranded forever.
   */
  const addrs = await conn.write('/ip/address/print', [`?interface=${bridge}`]);
  for (const stray of addrs.filter((a) => isManaged(a) && a.comment?.startsWith('ispPppoe gateway'))) {
    await cmd(conn, 'remove stray PPPoE gateway', '/ip/address/remove', [`=.id=${idOf(stray)}`]);
  }

  /**
   * No remote-address at all, rather than an empty one.
   *
   * Subscribers are addressed from here — the address arrives per login in
   * Framed-IP-Address — so the profile must not name a pool. Sending
   * `remote-address=` to say "none" looked like the way to express that, and
   * RouterOS 7 rejects it: it tries the value as a pool name, then as an
   * address, and fails both, which is why one empty argument produced
   * "input does not match any value of pool invalid value for argument
   * address" and stopped the whole push.
   *
   * An absent property is unset, which is what we wanted. On a profile that
   * already exists the property has to be actively cleared, and `!name` is the
   * API's way of removing a value — otherwise a profile left over from the
   * version that did create a pool would keep handing out its own addresses,
   * which is the bug this whole approach exists to prevent.
   */
  const profileFields = [
    // Same reasoning as remote-address just below: without a real gateway
    // there is nothing to set local-address to, and `!local-address=` clears
    // any value left over from a pool that existed on an earlier push and
    // has since been removed under Networks.
    ...(gateway ? [`=local-address=${gateway}`] : ['=!local-address=']),
    '=use-compression=no',
    '=use-encryption=no',
    '=only-one=yes',        // one session per subscriber, so a shared password is obvious
    `=comment=${managed('ispPppoe profile')}`,
  ];
  const profile = (await conn.write('/ppp/profile/print', [`?name=${profileName}`]))[0];
  if (profile) {
    // A DNS server an operator set is left alone; a profile with none is given one.
    const want = [...profileFields, '=!remote-address=', ...(profile['dns-server'] ? [] : [`=dns-server=${DEFAULT_PPP_DNS}`])];
    if (!unchanged(profile, want)) {
      await cmd(conn, 'PPP profile', '/ppp/profile/set', [`=.id=${idOf(profile)}`, ...want]);
    }
  } else {
    // A brand-new profile has no local-address to clear, and RouterOS 7
    // rejects `!local-address=` on /add the same way it rejects
    // `!remote-address=` there — "unset" only makes sense against something
    // that could already hold a value.
    const addFields = gateway ? profileFields : profileFields.filter((f) => f !== '=!local-address=');
    await cmd(conn, 'PPP profile', '/ppp/profile/add', [`=name=${profileName}`, ...addFields, `=dns-server=${DEFAULT_PPP_DNS}`]);
  }

  const serverFields = [
    `=interface=${bridge}`,
    `=default-profile=${profileName}`,
    `=service-name=${serviceName}`,
    '=disabled=no',
    '=one-session-per-host=yes',
    // Windows dials PPPoE with MS-CHAPv2 and refuses to fall back on its own —
    // it reports "the selected authentication protocol is not permitted on the
    // remote access server" and never sends credentials at all. Offering only
    // pap,chap therefore locked out every Windows client.
    //
    // All four work against a Cleartext-Password in radcheck, and the client
    // picks the strongest both ends share.
    '=authentication=pap,chap,mschap1,mschap2',
    // Sixty seconds, not RouterOS's ten: a short stall on a customer's line must not cost them a re-dial (see ensurePppoeKeepalive).
    '=keepalive-timeout=60',
  ];
  const server = (await conn.write('/interface/pppoe-server/server/print', [`?interface=${bridge}`]))[0];
  if (server) {
    if (!unchanged(server, serverFields)) {
      await cmd(conn, 'PPPoE server', '/interface/pppoe-server/server/set',
        [`=.id=${idOf(server)}`, ...serverFields]);
    }
  } else {
    await cmd(conn, 'PPPoE server', '/interface/pppoe-server/server/add', serverFields);
  }

  // Same reason as the hotspot: a subscriber given an address out of a private
  // pool with no NAT connects, authenticates, and reaches nothing.
  //
  // The pool range itself, not a /24 derived from the gateway. The default range
  // runs to 10.100.255.254, so a /24 would have covered the first 253
  // subscribers and left everyone after them without internet — a fault that
  // only appears once a site grows, and looks nothing like a NAT problem.
  // NAT still needs to know the range subscribers will be given, which is the
  // pool configured under Networks rather than anything on the router.
  const nat = natSubnet ? await applyNat(conn, { subnet: natSubnet }) : { wan: null };

  return { bridge, profile: profileName, nat: natSubnet, wan: nat.wan };
}

/**
 * The static half of "suspended/expired customers get 0kb": one address-list
 * entry covering the whole expired-pool range, and one filter rule dropping
 * forward traffic from it. Both are set-and-forget — after this runs once,
 * radius.js only ever has to put a subscriber's address inside the range
 * (or the Mikrotik-Address-List reply attribute walledGarden also sets, for
 * a subscriber that never reconnects into the range at all); nothing
 * per-subscriber needs pushing to the router again.
 *
 * `cidr` is the range from the tenant's own auto-created ip_pools row with
 * purpose='expired' — not offered under Networks, since it's system-managed
 * (see server.js's autoExpiredCidr/the Configure route).
 */
export async function applyRadioPool(conn, { cidr, iface = null } = {}) {
  if (!cidr) return { configured: false, done: [] };
  const done = [];
  const [base, bitsRaw] = String(cidr).split('/');
  const bits = Number(bitsRaw);
  const o = base.split('.').map(Number);
  if (o.length !== 4 || o.some((n) => !Number.isInteger(n) || n < 0 || n > 255) || !(bits >= 8 && bits <= 30)) {
    throw new Error(`${cidr} is not a usable range`);
  }

  // The router's own address in the range, on the port the radios are reached through: that is what makes the
  // radios reachable (from this system and from the router). Only when told which port; never guessed.
  // No port given: the same port the customers' PPPoE server runs on, so the devices sit with everyone else.
  if (!iface) {
    const srv = (await conn.write('/interface/pppoe-server/server/print', []))[0];
    iface = srv?.interface || null;
  }
  if (iface) {
    const net = ((o[0] << 24) >>> 0) + (o[1] << 16) + (o[2] << 8) + o[3];
    const gw = net + 1;
    const gwIp = [(gw >>> 24) & 255, (gw >>> 16) & 255, (gw >>> 8) & 255, gw & 255].join('.');
    // The port has to exist, or the address is created invalid ("unknown" interface) and nothing is reachable.
    const ports = await conn.write('/interface/print', [`?name=${iface}`]);
    if (!ports.length) throw new Error(`The port "${iface}" does not exist on this router. Edit the pool and leave the port blank to use the customers' port, or type the exact name.`);
    const have = await conn.write('/ip/address/print', []);
    const same = have.filter((a) => String(a.address).startsWith(`${gwIp}/`));
    const good = same.find((a) => a.interface === iface && String(a.invalid) !== 'true');
    if (!good) {
      // Ours, but on a port that is wrong or gone: replaced. Someone else's address is left alone.
      for (const bad of same.filter((a) => isManaged(a))) {
        await cmd(conn, 'remove the old radio management address', '/ip/address/remove', [`=.id=${idOf(bad)}`]);
      }
      if (!same.some((a) => !isManaged(a))) {
        await cmd(conn, 'radio management address', '/ip/address/add',
          [`=address=${gwIp}/${bits}`, `=interface=${iface}`, `=comment=${managed('radio management gateway')}`]);
        done.push(`address ${gwIp}/${bits} on ${iface}`);
      }
    }
  }

  // The radios may answer, but may not start anything: no new connection from the range is forwarded, so they have
  // no internet and cannot reach customers' networks. Connections this system opens to them are still answered.
  const rules = await conn.write('/ip/firewall/filter/print', []);
  const mine = rules.filter((r) => isManaged(r) && String(r.chain) === 'forward' && r['src-address'] === cidr
    && String(r.action) === 'drop');
  const want = ['=action=drop', '=chain=forward', `=src-address=${cidr}`, '=connection-state=new',
    `=comment=${managed(`radio management ${cidr} — no internet`)}`];
  if (mine.length) {
    if (!unchanged(mine[0], want)) await cmd(conn, 'radio no-internet rule', '/ip/firewall/filter/set', [`=.id=${idOf(mine[0])}`, ...want]);
  } else {
    await cmd(conn, 'radio no-internet rule', '/ip/firewall/filter/add', rules.length ? [...want, '=place-before=0'] : want);
    done.push(`rule dropping new connections from ${cidr}`);
  }
  for (const dupe of mine.slice(1)) await cmd(conn, 'remove duplicate radio rule', '/ip/firewall/filter/remove', [`=.id=${idOf(dupe)}`]);

  return { configured: true, cidr, done };
}

export async function applyExpiredPool(conn, { cidr } = {}) {
  if (!cidr) return { configured: false };
  const LIST = 'ispblocking';
  const done = [];

  const entries = await conn.write('/ip/firewall/address-list/print', [`?list=${LIST}`]);
  const mine = entries.filter((e) => isManaged(e));
  const wantAddr = ['=list=' + LIST, `=address=${cidr}`, `=comment=${managed('ispBlocking expired customers')}`];
  if (mine.length) {
    if (!unchanged(mine[0], wantAddr)) {
      await cmd(conn, 'ispblocking address list', '/ip/firewall/address-list/set',
        [`=.id=${idOf(mine[0])}`, ...wantAddr]);
    }
  } else {
    await cmd(conn, 'ispblocking address list', '/ip/firewall/address-list/add', wantAddr);
    done.push(`address list ${LIST} = ${cidr}`);
  }
  for (const dupe of mine.slice(1)) {
    await cmd(conn, 'remove duplicate ispblocking entry', '/ip/firewall/address-list/remove',
      [`=.id=${idOf(dupe)}`]);
  }

  const rules = await conn.write('/ip/firewall/filter/print', []);
  const mineRules = rules.filter((r) => isManaged(r)
    && String(r.chain) === 'forward' && r['src-address-list'] === LIST);
  // action, then chain, then src-address-list — no in-/out-interface: this has
  // to catch an expired customer regardless of which physical port or bridge
  // they come in on, not just one interface.
  const wantRule = ['=action=drop', '=chain=forward', `=src-address-list=${LIST}`,
    `=comment=${managed('ispBlocking expired customers')}`];
  if (mineRules.length) {
    if (!unchanged(mineRules[0], wantRule)) {
      await cmd(conn, 'ispblocking rule', '/ip/firewall/filter/set',
        [`=.id=${idOf(mineRules[0])}`, ...wantRule]);
    }
  } else {
    // Near the top: a forward-chain accept rule earlier in the list (NAT
    // masquerade setups often have one) would otherwise let the traffic
    // through before this is ever reached. "0" is a position in the router's
    // whole filter list, not the forward chain alone — on a router with no
    // firewall filter rules at all yet, that position does not exist and
    // RouterOS rejects the add with "no such item" (same failure as the WAN
    // DNS block above). Only meaningful, and only valid, once a rule exists
    // to land ahead of.
    await cmd(conn, 'ispblocking rule', '/ip/firewall/filter/add',
      rules.length ? [...wantRule, '=place-before=0'] : wantRule);
    done.push('filter rule dropping forward traffic from ' + LIST);
  }
  for (const dupe of mineRules.slice(1)) {
    await cmd(conn, 'remove duplicate ispblocking rule', '/ip/firewall/filter/remove',
      [`=.id=${idOf(dupe)}`]);
  }

  /**
   * Belt and braces: expired customers are also excluded from NAT itself, not
   * only dropped at the forward filter. A masquerade rule covering the whole
   * PPPoE pool sits right next to this — visible on the router as "NAT for
   * the blocked customers' pool" even though the forward-drop rule above is
   * what actually stops them today. If that filter rule is ever missing,
   * reordered behind something that accepts first, or fails to apply (as it
   * could on an empty ruleset before the fix above), masquerade would still
   * hand an expired customer a working route out. An srcnat accept rule for
   * the same address list stops NAT processing for that traffic outright —
   * the packet keeps its private source address and gets nowhere, a second,
   * independent block rather than relying on the filter rule alone.
   */
  const natRules = await conn.write('/ip/firewall/nat/print', []);
  const mineNat = natRules.filter((r) => isManaged(r)
    && String(r.chain) === 'srcnat' && r['src-address-list'] === LIST);
  const wantNat = ['=chain=srcnat', `=src-address-list=${LIST}`, '=action=accept',
    `=comment=${managed('ispBlocking expired customers — no NAT')}`];
  if (mineNat.length) {
    if (!unchanged(mineNat[0], wantNat)) {
      await cmd(conn, 'ispblocking no-NAT rule', '/ip/firewall/nat/set',
        [`=.id=${idOf(mineNat[0])}`, ...wantNat]);
    }
  } else {
    // Ahead of the masquerade rule for the same reason as above: an accept
    // rule after masquerade never gets reached, because masquerade itself
    // already terminated processing for every packet it translated.
    await cmd(conn, 'ispblocking no-NAT rule', '/ip/firewall/nat/add',
      natRules.length ? [...wantNat, '=place-before=0'] : wantNat);
    done.push('NAT rule excluding expired customers from masquerade');
  }
  for (const dupe of mineNat.slice(1)) {
    await cmd(conn, 'remove duplicate ispblocking no-NAT rule', '/ip/firewall/nat/remove',
      [`=.id=${idOf(dupe)}`]);
  }

  return { configured: true, list: LIST, cidr, done };
}

/**
 * The manufacturer half of a MAC address — the first three octets, assigned
 * to one vendor by the IEEE and never reused. Good enough to turn "MAC
 * ending FF:00:11" into "Samsung Electronics" for a guest picking their TV
 * out of a list of devices they cannot otherwise tell apart; not meant to be
 * exhaustive, just to cover the streaming/TV brands that actually turn up
 * on a hotspot.
 */
const OUI_VENDORS = {
  '00:12:FB': 'Samsung Electronics', '00:1D:25': 'Samsung Electronics', '5C:497D': 'Samsung Electronics',
  '00:1F:CD': 'LG Electronics', '10:F1:F2': 'LG Electronics', 'A8:16:B2': 'LG Electronics',
  '00:24:BE': 'Sony', 'FC:0F:E6': 'Sony', '54:42:49': 'Sony',
  'DC:44:6D': 'TCL', '2C:AB:33': 'TCL',
  '74:E1:82': 'Hisense',
  '58:D5:6E': 'Roku', 'B0:A7:37': 'Roku', 'AC:3F:A4': 'Roku',
  'F0:81:73': 'Amazon (Fire TV)', '4C:EF:C0': 'Amazon (Fire TV)', '68:37:E9': 'Amazon (Fire TV)',
  '54:60:09': 'Google (Chromecast)', 'F4:F5:D8': 'Google (Chromecast)', 'DA:A1:19': 'Google (Chromecast)',
  '64:CC:2E': 'Xiaomi', '28:6C:07': 'Xiaomi',
  '20:DF:B9': 'Vizio', '00:19:FB': 'Vizio',
};

function vendorFor(mac) {
  const oui = String(mac ?? '').toUpperCase().split(':').slice(0, 3).join(':');
  return OUI_VENDORS[oui] ?? null;
}

/**
 * Devices seen on this router's hotspot that have not authenticated —
 * candidates for "add this device" on the portal, when a guest's TV or
 * console has no way to type in a code itself.
 *
 * Read-only: this never changes anything on the router, only reports what
 * is already there. Vendor and hostname are both best-effort hints, not a
 * guarantee — a guest still has to recognise their own device.
 */
export async function nearbyDevices(conn) {
  const [hosts, leases] = await Promise.all([
    conn.write('/ip/hotspot/host/print', []).catch(() => []),
    conn.write('/ip/dhcp-server/lease/print', []).catch(() => []),
  ]);
  const hostnameByMac = new Map(
    leases.map((l) => [String(l['mac-address'] ?? '').toUpperCase(), l['host-name'] || null])
  );

  return hosts
    // 'user' is set once RouterOS has actually authenticated the host —
    // already-online devices (including the guest's own phone) have no
    // business showing up as something still to add.
    .filter((h) => !h.user && !['true', 'yes'].includes(String(h.bypassed)))
    .map((h) => {
      const mac = String(h['mac-address'] ?? '').toUpperCase();
      return {
        mac,
        address: h.address ?? null,
        vendor: vendorFor(mac),
        hostname: hostnameByMac.get(mac) ?? null,
        idleSeconds: h['idle-time'] ? hhmmssToSeconds(h['idle-time']) : null,
      };
    })
    .filter((d) => d.mac);
}

/**
 * Order devices by how quickly they answer a ping, closest first, so a guest's own TV
 * (on the same access point, a few milliseconds away) comes ahead of the fifty other
 * devices on a busy site. One ping each, ten at a time, and a device that does not
 * answer (asleep, or blocking it) simply sorts after every one that does, most recently
 * active first. Results are kept for twenty seconds per router so a page reload does not
 * ping everyone again.
 */
const pingCache = new Map();   // "<router>|<address>" -> { ms, at }

function rosTimeToMs(v) {
  // RouterOS answers "3ms", "500us" or "1ms234us" (older builds "3ms" only).
  const s = String(v ?? '');
  const sec = /(\d+(?:\.\d+)?)s(?!.)/.exec(s.replace(/\d+ms/g, '').replace(/\d+us/g, ''));
  const ms = /(\d+(?:\.\d+)?)ms/.exec(s);
  const us = /(\d+(?:\.\d+)?)us/.exec(s);
  if (!ms && !us && !sec) return null;
  return (sec ? Number(sec[1]) * 1000 : 0) + (ms ? Number(ms[1]) : 0) + (us ? Number(us[1]) / 1000 : 0);
}

export const byLatency = (a, b) => {
  const pa = a.pingMs, pb = b.pingMs;
  if (pa != null && pb != null) return pa - pb;
  if (pa != null) return -1;
  if (pb != null) return 1;
  return (a.idleSeconds ?? Infinity) - (b.idleSeconds ?? Infinity);
};

export async function rankByLatency(conn, devices, routerKey = '') {
  const now = Date.now();
  const out = devices.map((d) => ({ ...d, pingMs: null }));
  const todo = [];
  for (const d of out) {
    const hit = d.address ? pingCache.get(`${routerKey}|${d.address}`) : null;
    if (hit && now - hit.at < 20000) d.pingMs = hit.ms;
    else if (d.address) todo.push(d);
  }
  let next = 0;
  const worker = async () => {
    while (next < todo.length) {
      const d = todo[next++];
      try {
        const rows = await Promise.race([
          conn.write('/ping', [`=address=${d.address}`, '=count=1']),
          new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 2500)),
        ]);
        const reply = rows.find((r) => r.time != null && r.time !== '');
        d.pingMs = reply ? rosTimeToMs(reply.time) : null;
      } catch {
        d.pingMs = null;
      }
      pingCache.set(`${routerKey}|${d.address}`, { ms: d.pingMs, at: Date.now() });
    }
  };
  await Promise.all(Array.from({ length: Math.min(10, todo.length) }, worker));
  return out.sort(byLatency);
}

/**
 * Get a device online with no login step at all — the actual answer for a TV
 * with no browser, as opposed to nearbyDevices()/the shared-code path, which
 * still needs *some* browser to submit the form.
 *
 * Two things happen: a static DHCP lease pins the device to one IP forever
 * (queues target an address, not a MAC, so this has to be stable), and an
 * ip-binding of type=bypassed tells the hotspot to wave that MAC straight
 * through with no login page at all. Bypassed skips RADIUS entirely, so it
 * carries no rate limit on its own — the queue is what actually enforces the
 * plan's speed; without it a bypassed device would run at the router's full
 * uncapped rate, backwards from what a paying customer bought.
 *
 * This is also the actual fix for "no code sharing": nothing here is a
 * secret that can be typed into a second device. Access is tied to this one
 * MAC, full stop — the router simply does not consult a shared code for it.
 */
export async function bindDeviceByMac(conn, { mac, downKbps, upKbps, comment = '' }) {
  const MAC = String(mac).toUpperCase();
  const label = managed(`ispHotspot device ${comment}`.trim());

  // Static lease: the same MAC always gets the same address, which is what
  // lets a queue keyed on that address actually mean anything over time.
  const leases = await conn.write('/ip/dhcp-server/lease/print', [`?mac-address=${MAC}`]);
  let ip = leases[0]?.address;
  if (leases[0]) {
    if (leases[0]['dynamic'] !== 'false' && leases[0]['dynamic'] !== undefined) {
      await cmd(conn, 'pin device DHCP lease', '/ip/dhcp-server/lease/make-static', [`=.id=${idOf(leases[0])}`]);
      // Marked as ours: the reservation is given back a week after the plan expires (releaseDeviceLease), and only a
      // lease carrying this mark is ever removed.
      await cmd(conn, 'mark device DHCP lease', '/ip/dhcp-server/lease/set', [`=.id=${idOf(leases[0])}`, `=comment=${label}`]);
    }
  } else {
    throw new Error('This device has no DHCP lease yet — it needs to be connected to the WiFi first.');
  }

  // ip-binding: the actual bypass. Idempotent by MAC.
  const bindings = await conn.write('/ip/hotspot/ip-binding/print', [`?mac-address=${MAC}`]);
  const bindFields = [`=mac-address=${MAC}`, '=type=bypassed', `=comment=${label}`];
  if (bindings[0]) {
    if (!unchanged(bindings[0], bindFields)) {
      await cmd(conn, 'device ip-binding', '/ip/hotspot/ip-binding/set', [`=.id=${idOf(bindings[0])}`, ...bindFields]);
    }
  } else {
    await cmd(conn, 'device ip-binding', '/ip/hotspot/ip-binding/add', bindFields);
  }

  // The queue: the only thing standing between "bypassed" and unlimited speed.
  const queues = await conn.write('/queue/simple/print', [`?target=${ip}/32`]);
  const queueFields = [`=target=${ip}/32`, `=max-limit=${upKbps}k/${downKbps}k`, `=comment=${label}`];
  if (queues[0]) {
    if (!unchanged(queues[0], queueFields)) {
      await cmd(conn, 'device speed cap', '/queue/simple/set', [`=.id=${idOf(queues[0])}`, ...queueFields]);
    }
  } else {
    await cmd(conn, 'device speed cap', '/queue/simple/add', [`=name=${managed('ispHotspot-' + MAC.replace(/:/g, ''))}`, ...queueFields]);
  }

  return { mac: MAC, ip };
}

/**
 * What each bound device has moved so far, from the per-device queue bindDeviceByMac makes. These devices bypass
 * the hotspot login, so RADIUS accounting never sees them; the queue's byte counters are the only record. Returns
 * a Map of MAC -> { up, down } (up = sent by the device). The counters restart from zero when the router reboots.
 */
export async function deviceQueueCounters(conn) {
  const out = new Map();
  const queues = await conn.write('/queue/simple/print', []).catch(() => []);
  for (const q of queues) {
    const m = /^ispHotspot-([0-9A-Fa-f]{12})/.exec(String(q.name ?? ''));
    if (!m) continue;
    const [up, down] = String(q.bytes ?? '').split('/').map((n) => Number(n));
    if (!Number.isFinite(up) || !Number.isFinite(down)) continue;
    const hex = m[1].toUpperCase();
    out.set(hex.match(/../g).join(':'), { up, down });
  }
  return out;
}

/**
 * Undo bindDeviceByMac — called once the underlying voucher/device expires.
 *
 * Removing the ip-binding stops the *next* connection from bypassing again,
 * but RouterOS already decided this MAC was bypassed the moment it first saw
 * it, and keeps forwarding its traffic under that decision until something
 * makes it look again — deleting the config it originally checked does not
 * reopen that check. That is the whole bug this once was: the DB moved to
 * 'expired', the ip-binding and queue were gone, and the TV kept browsing
 * anyway, because nothing had ever told the router this specific device was
 * still live and needed kicking. A `type=bypassed` binding skips HotSpot's
 * authentication/session handling entirely, so a device using one never
 * shows up in /ip/hotspot/active at all (confirmed live) — /ip/hotspot/host
 * is its actual live table, and clearing this MAC's row there is what
 * forces RouterOS to re-evaluate it instead of sliding back through
 * bypassed on its very next packet before DHCP/ARP even notices it's gone.
 * The /ip/hotspot/active removal below still runs regardless — harmless for
 * a bypassed device (nothing to find there), but real for one that instead
 * typed a voucher code and got a normal authenticated session.
 */
/**
 * Give back the IP reserved for a device: remove its static DHCP lease, but only one this system made (marked in
 * bindDeviceByMac). Called a week after the device's plan expired; until then the lease stays so the same TV or
 * console keeps its address and is reconnected on the same IP when it pays again.
 */
export async function releaseDeviceLease(conn, { mac }) {
  const MAC = String(mac).toUpperCase();
  const leases = await conn.write('/ip/dhcp-server/lease/print', [`?mac-address=${MAC}`]);
  for (const l of leases) {
    if (isManaged(l)) await cmd(conn, 'release device DHCP lease', '/ip/dhcp-server/lease/remove', [`=.id=${idOf(l)}`]);
  }
}

export async function unbindDeviceByMac(conn, { mac }) {
  const MAC = String(mac).toUpperCase();
  const bindings = await conn.write('/ip/hotspot/ip-binding/print', [`?mac-address=${MAC}`]);
  for (const b of bindings) {
    if (isManaged(b)) await cmd(conn, 'remove device ip-binding', '/ip/hotspot/ip-binding/remove', [`=.id=${idOf(b)}`]);
  }
  const leases = await conn.write('/ip/dhcp-server/lease/print', [`?mac-address=${MAC}`]);
  const ip = leases[0]?.address;
  if (ip) {
    const queues = await conn.write('/queue/simple/print', [`?target=${ip}/32`]);
    for (const q of queues) {
      if (isManaged(q)) await cmd(conn, 'remove device speed cap', '/queue/simple/remove', [`=.id=${idOf(q)}`]);
    }
  }

  const active = await conn.write('/ip/hotspot/active/print', [`?mac-address=${MAC}`]).catch(() => []);
  for (const a of active) {
    await cmd(conn, 'kick live hotspot session', '/ip/hotspot/active/remove', [`=.id=${idOf(a)}`]);
  }
  const hosts = await conn.write('/ip/hotspot/host/print', [`?mac-address=${MAC}`]).catch(() => []);
  for (const h of hosts) {
    await cmd(conn, 'clear stale hotspot host cache', '/ip/hotspot/host/remove', [`=.id=${idOf(h)}`]);
  }
}

/**
 * The router's own copies of logins that billing already holds. RouterOS looks in its local lists first, so a leftover local hotspot
 * user or PPP secret answers the login itself (with its old password, speed and address) and RADIUS, and so billing's rules, never
 * hear about it. This lists them and, when apply is true, removes only the ones billing holds under exactly the same name.
 * Anyone online right now is left alone, and a service is skipped altogether when the router is not set to use RADIUS for it,
 * since the local list is then all it has. Nothing billing does not hold is ever touched.
 */
export async function removeLocalCopies(conn, { hotspotNames = [], pppNames = [], apply = false } = {}) {
  const part = () => ({ local: 0, held: 0, toRemove: 0, removed: 0, online: [], skipped: null, error: null });
  const out = { apply, hotspot: part(), ppp: part() };

  try {
    const profiles = await conn.write('/ip/hotspot/profile/print', []);
    const users = await conn.write('/ip/hotspot/user/print', []);
    out.hotspot.local = users.length;
    if (!profiles.some((p) => String(p['use-radius']) === 'true')) {
      out.hotspot.skipped = 'This router\'s hotspot is not set to use RADIUS, so its local users are all it has.';
    } else {
      const names = new Set(hotspotNames);
      const online = new Set((await conn.write('/ip/hotspot/active/print', [])).map((a) => a.user));
      for (const u of users) {
        if (!u.name || u.name === 'default-trial' || !names.has(u.name)) continue;
        out.hotspot.held++;
        if (online.has(u.name)) { out.hotspot.online.push(u.name); continue; }
        out.hotspot.toRemove++;
        if (apply) {
          await cmd(conn, 'remove local hotspot user', '/ip/hotspot/user/remove', [`=.id=${idOf(u)}`]);
          out.hotspot.removed++;
          await sleep(20);
        }
      }
    }
  } catch (e) { out.hotspot.error = e.message; }

  try {
    const aaa = await conn.write('/ppp/aaa/print', []);
    const secrets = await conn.write('/ppp/secret/print', []);
    out.ppp.local = secrets.length;
    if (!aaa.some((a) => String(a['use-radius']) === 'true')) {
      out.ppp.skipped = 'This router\'s PPP is not set to use RADIUS, so its local secrets are all it has.';
    } else {
      const names = new Set(pppNames);
      const online = new Set((await conn.write('/ppp/active/print', [])).map((a) => a.name));
      for (const sct of secrets) {
        if (!sct.name || !names.has(sct.name)) continue;
        out.ppp.held++;
        if (online.has(sct.name)) { out.ppp.online.push(sct.name); continue; }
        out.ppp.toRemove++;
        if (apply) {
          await cmd(conn, 'remove local PPP secret', '/ppp/secret/remove', [`=.id=${idOf(sct)}`]);
          out.ppp.removed++;
          await sleep(20);
        }
      }
    }
  } catch (e) { out.ppp.error = e.message; }
  return out;
}

/**
 * PPPoE keepalive. RouterOS ends a customer's session ("terminating... - peer is not responding") when their line has not answered its
 * checks for keepalive-timeout seconds, and the default is only 10. On a busy or slightly lossy line, a wireless link most of all, a
 * stall of more than ten seconds then costs the customer a full re-dial: some seconds with no internet while it reconnects. Sixty
 * seconds lets an ordinary stall pass; a line that is truly gone is still cleared within the minute.
 */
export async function ensurePppoeKeepalive(conn, seconds = 60) {
  let changed = 0;
  try {
    const servers = await conn.write('/interface/pppoe-server/server/print', []);
    for (const sv of servers) {
      const have = String(sv['keepalive-timeout'] ?? '').replace(/s$/, '');
      if (have === String(seconds)) continue;
      await conn.write('/interface/pppoe-server/server/set', [`=.id=${idOf(sv)}`, `=keepalive-timeout=${seconds}`]);
      changed += 1;
    }
  } catch (e) {
    console.warn('ensurePppoeKeepalive:', e.message);
  }
  return changed;
}

/**
 * A visitor typed a code that the router says is already in use. Only this same phone's own old session (left under an
 * address it no longer holds) is cleared, so it can sign in again. Another device's session is never dropped for it,
 * however idle: it is still connected, and the router ends it only when that device leaves the network. A session that is genuinely busy, or one belonging to this same device, is
 * left alone — the code really is in use.
 */
export async function releaseStaleHotspotUser(conn, { user, mac, login = true }) {
  const MAC = String(mac ?? '').toUpperCase();
  const rows = await conn.write('/ip/hotspot/active/print', [`?user=${user}`]).catch(() => []);
  const out = { found: rows.length, live: 0, released: 0, connected: false };
  // The address this phone holds right now (its current lease). A phone that rejoined the Wi-Fi on a new address still has its old
  // session listed under the old one; that session is the phone's own and is stale, so it must not block the phone's new login.
  let currentAddr = null;
  if (MAC) {
    const leases = await conn.write('/ip/dhcp-server/lease/print', [`?mac-address=${MAC}`]).catch(() => []);
    currentAddr = (leases.find((l) => l.status === 'bound') ?? leases[0])?.address ?? null;
  }
  for (const a of rows) {
    const rowMac = String(a['mac-address'] ?? '').toUpperCase();
    if (MAC && rowMac === MAC) {
      if (!currentAddr || !a.address || a.address === currentAddr) { out.live++; continue; }   // this device, same address: already connected
      await cmd(conn, 'release the old session of this phone', '/ip/hotspot/active/remove', [`=.id=${idOf(a)}`]);
      const old = await conn.write('/ip/hotspot/host/print', [`?address=${a.address}`]).catch(() => []);
      for (const h of old) await cmd(conn, 'clear the old address', '/ip/hotspot/host/remove', [`=.id=${idOf(h)}`]);
      out.released++;
      continue;
    }
    // Another device's session is never taken away, however quiet it is: it is still connected. The router itself
    // ends it once that device has left the network (keepalive) or its bundle runs out; until then the code is in use.
    out.live++;
  }
  if (login && out.released && !out.live && MAC) {
    const [host] = await conn.write('/ip/hotspot/host/print', [`?mac-address=${MAC}`]).catch(() => []);
    if (host?.address && String(host.authorized) !== 'true') {
      // The password of a voucher is its code (see issueVoucherAccess).
      await cmd(conn, 'log the visitor in', '/ip/hotspot/active/login',
        [`=user=${user}`, `=password=${user}`, `=ip=${host.address}`, `=mac-address=${MAC}`]);
      out.connected = true;
    }
  }
  return out;
}

/**
 * Every device this router has locked to a fixed IP — the admin-facing
 * counterpart to bindDeviceByMac/unbindDeviceByMac, which until now were
 * only ever called from the public hotspot voucher flow. bindDeviceByMac's
 * own bypassed ip-binding is exactly what makes a device invisible to
 * nearbyDevices() (already-online devices have nothing left to add), so
 * this reads that same table directly rather than trying to derive "locked"
 * from a list built to show the opposite.
 */
export async function boundDevices(conn) {
  const [bindings, leases, queues] = await Promise.all([
    conn.write('/ip/hotspot/ip-binding/print', ['?type=bypassed']).catch(() => []),
    conn.write('/ip/dhcp-server/lease/print', []).catch(() => []),
    conn.write('/queue/simple/print', []).catch(() => []),
  ]);
  const leaseByMac = new Map(leases.map((l) => [String(l['mac-address'] ?? '').toUpperCase(), l]));
  const queueByTarget = new Map(queues.map((q) => [String(q.target ?? '').split('/')[0], q]));

  return bindings
    .filter((b) => isManaged(b))
    .map((b) => {
      const mac = String(b['mac-address'] ?? '').toUpperCase();
      const lease = leaseByMac.get(mac);
      const ip = lease?.address ?? null;
      const queue = ip ? queueByTarget.get(ip) : null;
      const [upK, downK] = String(queue?.['max-limit'] ?? '').split('/').map((v) => parseInt(v, 10) || null);
      return {
        mac, ip, hostname: lease?.['host-name'] || null, vendor: vendorFor(mac),
        comment: String(b.comment ?? '').replace(/^ispHotspot device /, '').replace(/\s*\((managed|vibelink)\)$/, ''),
        downKbps: downK, upKbps: upK,
      };
    });
}

/** "01:23:45" (RouterOS uptime/idle-time shape) -> seconds, for sorting by how recently a device was active. */
function hhmmssToSeconds(v) {
  const parts = String(v).match(/(\d+)d|(\d+)h|(\d+)m|(\d+)s/g) ?? [];
  let total = 0;
  for (const p of parts) {
    const n = parseInt(p, 10);
    if (p.endsWith('d')) total += n * 86400;
    else if (p.endsWith('h')) total += n * 3600;
    else if (p.endsWith('m')) total += n * 60;
    else if (p.endsWith('s')) total += n;
  }
  return total;
}

/**
 * Who is connected right now, asked of the router rather than inferred.
 *
 * The authoritative answer to "is this customer online". RADIUS accounting is
 * the usual source and is better when it works — it arrives by itself — but it
 * is silent whenever the tunnel is down or accounting was never enabled, and
 * silence there is indistinguishable from everybody being offline.
 *
 * Both services, because a router commonly serves both and the operator asked
 * one question. A missing menu is not an error: a PPPoE-only box has no
 * /ip/hotspot/active and should still report its PPPoE sessions.
 */
export async function activeSessions(conn, { strict = false } = {}) {
  const out = [];

  const read = async (path, service) => {
    try {
      return (await conn.write(path, [])).map((row) => ({
        service,
        username: String(row.name ?? row.user ?? '').trim(),
        // PPP calls it address, hotspot calls it address too, but a hotspot row
        // may carry only a MAC — an entry with no username is no use to us.
        address: String(row.address ?? '').trim() || null,
        // PPP's own device identifier is caller-id; hotspot's is mac-address.
        // Used by import-secrets to match a live hotspot session back to a
        // MAC-locked subscriber rather than by username, which a hotspot
        // login commonly does not have at all.
        mac: String(row['caller-id'] ?? row['mac-address'] ?? '').trim().toUpperCase() || null,
        // How long this session has already run — import-secrets uses it,
        // against the hotspot server's own profile session-timeout, to work
        // out how much of that session's time a migrated guest has left.
        uptime: String(row.uptime ?? '').trim() || null,
        sessionId: String(row['session-id'] ?? '').trim() || null,
      })).filter((r) => r.username);
    } catch (e) {
      // strict: a PPP list that could not be read is an error, not "nobody is connected"
      if (strict && service === 'pppoe') throw e;
      return [];
    }
  };

  out.push(...await read('/ppp/active/print', 'pppoe'));
  out.push(...await read('/ip/hotspot/active/print', 'hotspot'));
  return out;
}

export const durationSeconds = (s) => parseRouterOSDuration(s);

/**
 * RouterOS duration string -> seconds. Two shapes seen in the wild:
 * "1d02:03:04" (uptime, always this style once a session has run a full day)
 * and "2h3m4s" / "3m4s" / "45s" (uptime under a day, and how a configured
 * value like a profile's session-timeout reads back). Returns null rather
 * than throwing on anything unrecognised — a format this hasn't seen before
 * should make the import skip that one session's time calculation, not fail
 * the whole import.
 */
function parseRouterOSDuration(s) {
  if (!s) return null;
  const str = String(s).trim();

  const withDay = /^(\d+)d(\d{2}):(\d{2}):(\d{2})$/.exec(str);
  if (withDay) {
    const [, d, h, m, sec] = withDay.map(Number);
    return d * 86400 + h * 3600 + m * 60 + sec;
  }
  const clock = /^(\d{2}):(\d{2}):(\d{2})$/.exec(str);
  if (clock) {
    const [, h, m, sec] = clock.map(Number);
    return h * 3600 + m * 60 + sec;
  }
  const units = /^(?:(\d+)w)?(?:(\d+)d)?(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/.exec(str);
  if (units && str !== '') {
    const [, w, d, h, m, sec] = units.map((x) => Number(x) || 0);
    return w * 604800 + d * 86400 + h * 3600 + m * 60 + sec;
  }
  return null;
}

/** The router's own hotspot users (IP → Hotspot → Users), as the import reads them. */
export async function hotspotUsers(conn) {
  try {
    const rows = await conn.write('/ip/hotspot/user/print', []);
    // The time a user is allowed often lives on its profile ("2 HOUR", "1 HOUR" …), not on the user itself.
    const profiles = new Map((await conn.write('/ip/hotspot/user/profile/print', []).catch(() => []))
      .map((p) => [p.name, {
        timeoutSec: parseRouterOSDuration(p['session-timeout']),
        rateLimit: String(p['rate-limit'] ?? '').trim() || null,          // "rx/tx", e.g. 2M/4M
        sharedUsers: Number(p['shared-users']) > 0 ? Number(p['shared-users']) : null,
      }]));
    const users = rows.map((r) => ({
      name: String(r.name ?? '').trim(),
      password: String(r.password ?? ''),
      profile: r.profile ?? null,
      profileLimitSec: profiles.get(r.profile)?.timeoutSec ?? null,
      profileRateLimit: profiles.get(r.profile)?.rateLimit ?? null,
      profileSharedUsers: profiles.get(r.profile)?.sharedUsers ?? null,
      limitUptimeSec: parseRouterOSDuration(r['limit-uptime']),
      uptimeSec: parseRouterOSDuration(r.uptime) ?? 0,
      mac: String(r['mac-address'] ?? '').trim().toUpperCase() || null,
      comment: String(r.comment ?? ''),
      disabled: String(r.disabled) === 'true',
      dynamic: String(r.dynamic) === 'true',
    })).filter((u) => u.name);
    return { users, error: null };
  } catch (e) {
    // Not fatal to the PPPoE import, but said out loud: an empty list and a failed read must not look the same.
    return { users: [], error: String(e?.message ?? e).slice(0, 200) };
  }
}

/**
 * How much session time each currently-active hotspot guest has left,
 * against the hotspot server's own profile session-timeout — the shape this
 * project's hotspot deployments actually use: one shared limit for everyone
 * on the server, not a per-user allowance. Used only by import-secrets, to
 * carry a migrated guest's remaining time into a real voucher instead of
 * quietly discarding it the moment the router comes under billing control.
 *
 * Returns a Map from MAC to remaining minutes (floored, never negative — a
 * session already past its nominal timeout that the router simply hasn't
 * gotten around to dropping yet reads as 0 remaining, not a negative
 * number). A server with no profile, no session-timeout configured on it
 * (untimed access), or an unparseable duration anywhere yields an empty
 * map — the caller falls back to no remaining-time guess rather than a
 * wrong one.
 */
export async function hotspotSessionRemaining(conn) {
  try {
    const active = await conn.write('/ip/hotspot/active/print', []);
    const out = new Map();

    /*
     * The router's own answer first.
     *
     * Every active hotspot row carries session-time-left — the time the
     * router itself will still allow this login, whatever profile or RADIUS
     * Session-Timeout set it. It is the authoritative number, and it needs no
     * guessing about which profile applies. The calculation below used to be
     * the only source, and it looked the hotspot *server* profile's name up
     * among the *user* profiles — two different lists on RouterOS — so on a
     * router whose server profile is not also a user profile (the normal
     * arrangement) it found nothing and every guest came out "unknown".
     */
    for (const row of active) {
      const mac = String(row['mac-address'] ?? '').trim().toUpperCase();
      if (!mac) continue;
      const left = parseRouterOSDuration(row['session-time-left']);
      if (left != null) out.set(mac, Math.max(0, Math.floor(left / 60)));
    }
    if (out.size === active.filter((r) => r['mac-address']).length) return out;

    // A row with no session-time-left (an untimed login) falls back to the
    // server's own profile timeout, when there is one.
    const [servers, profiles] = await Promise.all([
      conn.write('/ip/hotspot/print', []),
      conn.write('/ip/hotspot/user/profile/print', []),
    ]);
    const server = servers[0];
    const profile = profiles.find((p) => p.name === server?.profile)
      ?? profiles.find((p) => p.name === 'default');
    const limitSeconds = parseRouterOSDuration(profile?.['session-timeout']);
    if (!limitSeconds) return out;

    for (const row of active) {
      const mac = String(row['mac-address'] ?? '').trim().toUpperCase();
      if (!mac || out.has(mac)) continue;
      const usedSeconds = parseRouterOSDuration(row.uptime) ?? 0;
      out.set(mac, Math.max(0, Math.floor((limitSeconds - usedSeconds) / 60)));
    }
    return out;
  } catch {
    return new Map();
  }
}

/**
 * Read back what the router actually believes about RADIUS.
 *
 * Pushing configuration and assuming it took is how the last few days went. This
 * compares the router's own view against what the server expects and names each
 * mismatch, so "RADIUS is not working" becomes a specific wrong value.
 */
/**
 * A description of a secret that is safe to put on screen: how long it is, and
 * six hex characters of its SHA-256. Enough to tell two values apart, useless to
 * anyone reading over a shoulder.
 */
function fingerprint(v) {
  if (v == null || v === '') return 'nothing';
  const s = String(v);
  const hash = nodeCrypto.createHash('sha256').update(s).digest('hex').slice(0, 6);
  const padded = s !== s.trim() ? ', has surrounding whitespace' : '';
  return `${s.length} chars #${hash}${padded}`;
}

/**
 * Why the login page is not appearing.
 *
 * A captive portal that does not pop has half a dozen causes that all look
 * identical from the guest's phone: they associate, they get an address, and
 * nothing happens. Every one of them is visible on the router, so guessing at
 * them one at a time — which is how this has been going — is unnecessary.
 *
 * Reads only. Nothing here changes the router.
 */
export async function hotspotCheck(conn, { bridge = null } = {}) {
  const [servers, profiles, dhcpServers, addresses, ifaces, walled, dns] = await Promise.all([
    conn.write('/ip/hotspot/print', []),
    conn.write('/ip/hotspot/profile/print', []),
    conn.write('/ip/dhcp-server/print', []),
    conn.write('/ip/address/print', []),
    conn.write('/interface/print', []),
    conn.write('/ip/hotspot/walled-garden/print', []),
    conn.write('/ip/dns/print', []),
  ]);

  // Addresses and DHCP servers report `interface` as an internal id, so every
  // comparison here goes through the name. This has caught us out repeatedly.
  const nameById = new Map(ifaces.map((i) => [idOf(i), i.name]));
  const ifName = (ref) => nameById.get(String(ref)) ?? String(ref ?? '');

  const yes = (v) => v === 'true' || v === 'yes';
  const enabled = servers.filter((h) => !yes(h.disabled));
  const server = (bridge && enabled.find((h) => ifName(h.interface) === bridge)) ?? enabled[0];
  const iface = server ? ifName(server.interface) : null;

  const profile = server
    ? profiles.find((p) => p.name === server.profile)
    : null;

  const checks = [];
  const add = (name, ok, detail) => checks.push({ name, ok, detail });

  add('a hotspot server exists and is enabled',
    !!server,
    servers.length
      ? `${servers.length} defined, ${enabled.length} enabled`
      : 'none on this router — press Hotspot and pick the LAN ports to build one');

  if (!server) return { checks, ok: false, interface: null };

  add(`it is running on ${iface}`, !!iface,
    `guests must be on ${iface || 'that interface'}; anyone on another port is never intercepted`);

  const addr = addresses.find((a) => ifName(a.interface) === iface
    && String(a.address).split('/')[0] === String(profile?.['hotspot-address'] ?? ''));
  add('the gateway address is on that interface',
    !!addr,
    addr ? `${addr.address}`
      : `the profile says hotspot-address=${profile?.['hotspot-address'] ?? '(unset)'}, `
        + `which is not an address on ${iface} — the portal has nothing to answer on`);

  const dhcp = dhcpServers.find((d) => ifName(d.interface) === iface && !yes(d.disabled));
  add('a DHCP server hands out addresses there',
    !!dhcp,
    dhcp ? `${dhcp.name}, pool ${dhcp['address-pool']}`
      : `no enabled DHCP server on ${iface} — a guest with no address never reaches the portal, `
        + 'and a phone that self-assigns shows "connected, no internet"');

  add('login is by http-pap',
    String(profile?.['login-by'] ?? '').includes('http-pap'),
    `login-by=${profile?.['login-by'] ?? '(unset)'} — http-chap needs the page to hash the `
      + 'password, and ours does not, so every voucher is refused');

  add('RADIUS is on for the hotspot',
    yes(profile?.['use-radius']),
    `use-radius=${profile?.['use-radius'] ?? 'no'} — without it vouchers are checked against `
      + 'the user list on the router itself, which is empty');

  /**
   * The page itself, in the directory the profile actually uses.
   *
   * html-directory varies between builds — "hotspot" on some, "flash/hotspot"
   * on others — and a login.html written to the wrong one leaves MikroTik's
   * stock page in place while every push reports success.
   */
  const dir = String(profile?.['html-directory'] ?? 'hotspot').replace(/\/+$/, '');
  const files = await conn.write('/file/print', [`?name=${dir}/login.html`]);
  const size = Number(files[0]?.size ?? 0);
  add('our login page is installed',
    size > 1000,
    size
      ? `${dir}/login.html is ${size} bytes`
      : `${dir}/login.html is missing — guests get MikroTik's stock page, or none`);

  add('the walled garden lets payment through',
    walled.length > 0,
    walled.length
      ? `${walled.length} rule(s)`
      : 'empty — a guest cannot reach M-Pesa before paying, so nobody can buy anything');

  /**
   * Whether a guest can resolve a name at all — checked here because it is
   * the single most common reason "the popup does not appear" turns out to
   * have nothing to do with the portal page, the walled garden, or anything
   * else this function already checks. The OS shows the captive-portal
   * prompt only after its own connectivity-check request fails in a
   * particular way; a DNS server that refuses to answer produces "no
   * internet" instead, silently, with every other setting here perfectly
   * correct.
   */
  const remote = dns[0]?.['allow-remote-requests'];
  add('the DNS proxy will answer guests',
    remote === 'true' || remote === 'yes',
    remote === 'true' || remote === 'yes'
      ? 'guests can resolve names through the router'
      : `allow-remote-requests=${remote ?? '(unset)'} — a phone handed this router as its DNS `
        + 'server cannot resolve anything at all, including the check the OS uses to decide '
        + 'whether to show the login prompt. Press Hotspot or Configure again to fix this.');

  add('the DNS proxy has a resolver to ask',
    hasUpstreamDns(dns[0]),
    hasUpstreamDns(dns[0])
      ? `${dns[0].servers || dns[0]['dynamic-servers']}`
      : '/ip dns has no servers and none learned from the uplink — the router cannot resolve any name for guests, so the browser says '
        + '"DNS address could not be found" and the login page never loads. Press Hotspot or Configure again to fix this.');

  return { checks, ok: checks.every((c) => c.ok), interface: iface, htmlDirectory: dir };
}

export async function radiusCheck(conn, { serverIp, secret, coaPort = 3799 }) {
  const [servers, incoming, aaa] = await Promise.all([
    conn.write('/radius/print', []),
    conn.write('/radius/incoming/print', []),
    conn.write('/ppp/aaa/print', []),
  ]);

  const mine = servers.filter((s) => String(s.address) === String(serverIp));
  const inc = incoming[0] ?? {};
  const ppp = aaa[0] ?? {};
  const yes = (v) => v === 'true' || v === 'yes';

  const checks = [
    {
      name: `RADIUS server ${serverIp} configured`,
      ok: mine.length > 0,
      detail: mine.length ? `${mine.length} entr${mine.length === 1 ? 'y' : 'ies'}`
        : `router lists ${servers.length} RADIUS server(s), none at ${serverIp}`,
    },
    {
      name: 'shared secret matches',
      ok: mine.some((s) => s.secret === secret),
      /*
       * When they differ, say *how* without printing either.
       *
       * "The secret is wrong" has been the answer for days without being
       * actionable. A length and a short fingerprint distinguish the cases that
       * matter: different lengths means the wrong value was written, same length
       * with different fingerprints means two different values, and identical
       * fingerprints with a failing comparison means whitespace or encoding
       * rather than the value itself.
       */
      detail: mine.length
        ? `server holds ${fingerprint(secret)}, router holds ${mine.map((m) => fingerprint(m.secret)).join(' / ')}`
        : 'no entry to compare',
    },
    {
      name: 'used for PPPoE',
      ok: mine.some((s) => String(s.service ?? '').includes('ppp')),
      detail: mine[0]?.service ? `service=${mine[0].service}` : 'no entry',
    },
    {
      name: 'accepts CoA',
      ok: yes(inc.accept),
      detail: `accept=${inc.accept ?? '?'} — /radius incoming set accept=yes`,
    },
    {
      name: `CoA port ${coaPort}`,
      ok: String(inc.port ?? '') === String(coaPort),
      detail: `router listens on ${inc.port ?? '?'}`,
    },
    {
      name: 'PPP uses RADIUS',
      ok: yes(ppp['use-radius']),
      detail: `use-radius=${ppp['use-radius'] ?? '?'}`,
    },
    {
      name: 'PPP accounting on',
      ok: yes(ppp.accounting),
      detail: `accounting=${ppp.accounting ?? '?'}`,
    },
    {
      name: 'interim updates set',
      ok: !!ppp['interim-update'] && ppp['interim-update'] !== '00:00:00',
      detail: `interim-update=${ppp['interim-update'] ?? '?'} — without it usage only lands when a session ends`,
    },
  ];

  return { checks, ok: checks.every((c) => c.ok) };
}

/** Identity and version, for the Routers screen and for choosing OVPN cipher names. */
export async function identify(conn) {
  const [res] = await conn.write('/system/resource/print', []);
  const [ident] = await conn.write('/system/identity/print', []);
  return {
    version: res?.version ?? null,
    board: res?.['board-name'] ?? null,
    identity: ident?.name ?? null,
  };
}

/**
 * The full "what is this box" picture for the Routers screen's own System info
 * view — identify() above only ever kept the three fields Configure itself
 * needs (version, board, identity), not the live health an operator actually
 * opens this for: is it overloaded, low on memory, or just freshly rebooted.
 */
export async function systemInfo(conn) {
  const [res] = await conn.write('/system/resource/print', []);
  const [ident] = await conn.write('/system/identity/print', []);
  const toNum = (v) => (v == null ? null : Number(v));
  return {
    identity: ident?.name ?? null,
    version: res?.version ?? null,
    board: res?.['board-name'] ?? null,
    architecture: res?.['architecture-name'] ?? null,
    cpuLoadPct: toNum(res?.['cpu-load']),
    freeMemoryBytes: toNum(res?.['free-memory']),
    totalMemoryBytes: toNum(res?.['total-memory']),
    freeHddBytes: toNum(res?.['free-hdd-space']),
    totalHddBytes: toNum(res?.['total-hdd-space']),
    // RouterOS's own duration format ("1w2d3h4m5s") — left as-is rather than parsed
    // into seconds, since that's exactly how Winbox itself shows it and an operator
    // comparing the two should see the same string.
    uptime: res?.uptime ?? null,
    ...(await uplinkUsage(conn)),
  };
}

/**
 * Everything the Router details page shows, read live: systemInfo plus CPU cores and frequency, the board's model, serial and firmware, how many
 * PPPoE and hotspot users are connected right now (counted on the router, never listed), its IP addresses, and the raw resource/board rows.
 * The extra reads are best effort: one the router refuses is left empty and the rest still shows.
 */
export async function routerDetails(conn) {
  const base = await systemInfo(conn);
  const [res] = await conn.write('/system/resource/print', []).catch(() => []);
  const [rb] = await conn.write('/system/routerboard/print', []).catch(() => []);
  const count = async (p) => {
    try { const c = await conn.write(p, ['=count-only=']); const n = Number(Array.isArray(c) ? c[0]?.ret : c?.ret); return Number.isFinite(n) ? n : null; } catch { return null; }
  };
  const addresses = (await conn.write('/ip/address/print', ['=.proplist=address,network,interface,disabled,dynamic,invalid,comment']).catch(() => []))
    .map((a) => ({ address: a.address ?? null, network: a.network ?? null, interface: a.interface ?? null, disabled: a.disabled === 'true', dynamic: a.dynamic === 'true', invalid: a.invalid === 'true', comment: a.comment ?? null }));
  const num = (v) => (v == null || v === '' ? null : Number(v));
  return {
    ...base,
    cpuCount: num(res?.['cpu-count']),
    cpuFrequencyMhz: num(res?.['cpu-frequency']),
    cpu: res?.cpu ?? null,
    platform: res?.platform ?? null,
    buildTime: res?.['build-time'] ?? null,
    model: rb?.model ?? null,
    serial: rb?.['serial-number'] ?? null,
    firmware: rb?.['current-firmware'] ?? null,
    activePppoe: await count('/ppp/active/print'),
    activeHotspot: await count('/ip/hotspot/active/print'),
    addresses,
    raw: { resource: res ?? null, routerboard: rb ?? null },
  };
}

/**
 * What the router has carried since it last started: the counters on the interface its default route leaves through
 * (the uplink), plus every physical port. RouterOS interface counters restart at zero on a reboot, so this covers
 * exactly the uptime period. Best-effort: a router that will not answer returns nothing and the rest of System info
 * still shows.
 */
async function uplinkUsage(conn) {
  try {
    const bytes = (v) => (v == null ? null : Number(v));
    const ifaces = await conn.write('/interface/print', ['=stats=']);
    // The interface the active default route uses: gateway-status reads "10.0.0.1 reachable via ether1".
    const routes = await conn.write('/ip/route/print', ['?dst-address=0.0.0.0/0']).catch(() => []);
    const active = routes.find((r) => r.active === 'true' && r.disabled !== 'true') ?? routes[0];
    const via = /via\s+(\S+)/.exec(String(active?.['gateway-status'] ?? ''))?.[1]
      ?? String(active?.['immediate-gw'] ?? '').split('%')[1] ?? null;
    const up = via ? ifaces.find((i) => i.name === via) : null;
    return {
      uplink: up ? { name: up.name, rxBytes: bytes(up['rx-byte']), txBytes: bytes(up['tx-byte']) } : null,
      ports: ifaces.filter((i) => i.type === 'ether').map((i) => ({
        name: i.name, running: i.running === 'true', rxBytes: bytes(i['rx-byte']), txBytes: bytes(i['tx-byte']),
      })),
    };
  } catch {
    return { uplink: null, ports: [] };
  }
}

/**
 * RouterOS returns each ping reply's round-trip time as a raw duration
 * string ("1ms200us", "500us", "2s100ms") — parseRouterOSDuration above only
 * handles second-granularity durations (hotspot/PPPoE session lengths), not
 * the sub-second units a ping actually needs, so this is a separate, small
 * parser rather than trying to stretch that one to cover both.
 */
function parsePingTime(s) {
  if (!s) return null;
  const str = String(s).trim();
  const m = /^(?:(\d+)s)?(?:(\d+)ms)?(?:(\d+)us)?$/.exec(str);
  if (!m || str === '') return null;
  const [, sec, ms, us] = m.map((x) => Number(x) || 0);
  return sec * 1000 + ms + us / 1000;
}

/**
 * The router's own view of its uplink — RouterOS pinging a real internet
 * host itself, not through our tunnel — separate from how fast *we* can
 * reach the router (see the caller in server.js, which times its own round
 * trip over the same connection this runs on). A rural site can have a
 * perfectly healthy tunnel to us and still be miserable to actually use if
 * its own uplink to the internet is slow or dropping packets; a low
 * server-to-router number with a bad router-to-internet number is exactly
 * that shape, and worth telling apart from a tunnel problem.
 */
export async function pingHost(conn, address, count = 4) {
  const rows = await conn.write('/ping', [`=address=${address}`, `=count=${String(count)}`]);
  const times = [];
  let received = 0;
  for (const r of rows) {
    if (r.time == null) continue;
    received++;
    const t = parsePingTime(r.time);
    if (t != null) times.push(t);
  }
  const sent = rows.length || count;
  return {
    address, sent, received,
    lossPct: sent ? Math.round(((sent - received) / sent) * 100) : 100,
    avgMs: times.length ? Math.round((times.reduce((a, b) => a + b, 0) / times.length) * 10) / 10 : null,
    minMs: times.length ? Math.min(...times) : null,
    maxMs: times.length ? Math.max(...times) : null,
  };
}

/**
 * Every MAC this router's bridge can currently see, across every bridge port —
 * a pure Layer-2 device (a repeater or a dumb "bridge" AP extending hotspot
 * coverage, with no management IP of its own to ping) has no other way to
 * report itself as alive. RouterOS ages an entry out of this table on its
 * own after a stretch of no traffic (a few minutes, by default) — the table
 * simply not listing a MAC anymore already means "not seen recently," with
 * no separate staleness window for a caller to compute on top of it. Read-only.
 */
export async function bridgeHosts(conn) {
  const rows = await conn.write('/interface/bridge/host/print', []);
  return rows
    .map((r) => String(r['mac-address'] ?? '').toUpperCase())
    .filter(Boolean);
}

export const close = (conn) => { try { conn.close(); } catch { /* already gone */ } };

/**
 * Leftovers from a previous billing system.
 *
 * A router taken over from another billing system still carries that system's
 * firewall rules, NAT, mangle marks and walled-garden entries. They fight ours:
 * a stale "unpaid" drop rule cuts off a customer who has paid, a second
 * masquerade hides who is who, and an old walled garden lets guests reach
 * places we did not allow.
 *
 * This is deliberately a scan-then-confirm pair rather than a wipe. The
 * operator's own rules — port forwards, the router's protection, the default
 * config — look exactly like a previous system's to anything that has not been
 * told which is which, so the scan only *proposes* rows and the caller shows
 * them before anything is removed.
 *
 * Never proposed, whatever the comment says:
 *  - anything we manage ourselves (the tag) or the router manages (dynamic);
 *  - MikroTik's own default config ("defconf");
 *  - chain=input. Those rules protect the router itself and can be the very
 *    rule that lets our tunnel reach its API — removing one is how a router
 *    ends up locked out of its own management.
 */
const LEGACY_STRONG = /mikhmon|splynx|nuxbill|uisp|ucrm|powerisp|radiusdesk|sas4|isp[ _-]?billing|mikrotik[ _-]?billing|billing|unpaid|overdue|expired|suspend|debt|voucher|radius/i;
const LEGACY_WEAK = /hotspot|pppoe|captive|portal|redirect|block|disabled|no[ _-]?pay|walled|\bisp\b/i;

const LEGACY_MENUS = [
  ['/ip/firewall/filter', 'Firewall filter', true],
  ['/ip/firewall/nat', 'NAT', true],
  ['/ip/firewall/mangle', 'Mangle', true],
  ['/ip/firewall/raw', 'Raw', true],
  ['/ip/hotspot/walled-garden', 'Walled garden (hosts)', false],
  ['/ip/hotspot/walled-garden/ip', 'Walled garden (addresses)', false],
];

function describeRule(row) {
  const parts = [];
  for (const k of ['chain', 'action', 'protocol', 'src-address', 'dst-address', 'dst-host', 'dst-port',
    'in-interface', 'out-interface', 'src-address-list', 'dst-address-list', 'address-list']) {
    if (row[k] !== undefined && row[k] !== '') parts.push(`${k}=${row[k]}`);
  }
  const text = parts.join(' ') || '(no fields)';
  const c = row.comment ? ` — "${row.comment}"` : '';
  return (text + c).slice(0, 220);
}

/** Read every candidate; nothing is changed. */
export async function findLegacyRules(conn) {
  const items = [];
  for (const [menu, section, isFirewall] of LEGACY_MENUS) {
    let rows;
    try {
      rows = await conn.write(`${menu}/print`, []);
    } catch {
      continue;   // e.g. no /ip/firewall/raw on an older RouterOS
    }
    for (const row of rows) {
      if (isManaged(row) || isDynamic(row)) continue;
      const comment = String(row.comment ?? '');
      if (/^defconf/i.test(comment)) continue;
      if (isFirewall && String(row.chain) === 'input') continue;

      let why;
      let strong;
      if (!isFirewall) {
        // The walled garden is wholly ours to manage: anything in it that we
        // did not put there is an old system's allow-list.
        why = 'Not created by Vibelink — the walled garden is managed entirely from here';
        strong = true;
      } else {
        const text = [comment, row['address-list'], row['src-address-list'], row['dst-address-list'],
          row['new-connection-mark'], row['new-packet-mark'], row['new-routing-mark'], row['jump-target']]
          .filter(Boolean).join(' ');
        const hit = LEGACY_STRONG.exec(text);
        const weak = hit ? null : LEGACY_WEAK.exec(text);
        if (!hit && !weak) continue;
        why = hit ? `Looks like a billing system's rule ("${hit[0]}")` : `Might be an old rule ("${weak[0]}") — check before removing`;
        strong = !!hit;
        // A masquerade that is not ours may be the only thing giving the LAN
        // internet; ours covers the subscriber pools, not the operator's own
        // network. Never pre-selected.
        if (menu === '/ip/firewall/nat' && String(row.action) === 'masquerade') {
          strong = false;
          why += ' — a masquerade: removing it can cut internet for a network Vibelink does not cover';
        }
      }
      items.push({ key: `${menu}|${idOf(row)}`, menu, id: idOf(row), section, summary: describeRule(row), why, strong });
    }
  }
  return items;
}

/**
 * Remove the chosen rows, after saving a backup of the router's configuration
 * on the router itself. If the backup cannot be confirmed nothing is removed:
 * a cleanup that cannot be undone is not one to start.
 *
 * Only keys the scan itself returns are honoured — the caller's list is a
 * selection from it, never a path or an id we would act on unchecked.
 */
export async function removeLegacyRules(conn, keys) {
  const found = await findLegacyRules(conn);
  const chosen = found.filter((i) => keys.includes(i.key));
  if (!chosen.length) return { backup: null, removed: 0, failed: [] };

  const stamp = new Date().toISOString().slice(0, 16).replace(/[-:T]/g, '');
  const name = `vibelink-before-cleanup-${stamp}`;
  await conn.write('/export', [`=file=${name}`]);
  await sleep(1500);
  const files = await conn.write('/file/print', []);
  if (!files.some((f) => String(f.name).startsWith(name))) {
    throw new Error('Could not save a backup of the router configuration, so nothing was removed.');
  }

  let removed = 0;
  const failed = [];
  for (const item of chosen) {
    try {
      await conn.write(`${item.menu}/remove`, [`=.id=${item.id}`]);
      removed += 1;
    } catch (e) {
      failed.push({ summary: item.summary, error: String(e.message ?? e) });
    }
    await sleep(40);
  }
  return { backup: `${name}.rsc`, removed, failed };
}


// ───────────────────────────────────────────────────────────────────────────────
// Anti-tunnel hardening
// ───────────────────────────────────────────────────────────────────────────────

/** What is on by default: the rules that cost an honest guest nothing. SNI checking and VPN-port blocking are the tenant's choice. */
export const ANTI_TUNNEL_DEFAULTS = { dns: true, icmp: true, ipv6: true, sni: false, vpnPorts: false };
const AT = 'ispAntiTunnel';

/**
 * The firewall rules wanted for a hotspot network, as plain data (no router needed to test it).
 *
 *   dns       the router's DNS is open to guests by necessity (without it the login popup never appears), so a tunnel through it (iodine,
 *             dnscat, every "free internet" app) is the way out before paying. A tunnel needs long names and a steady stream: ordinary
 *             lookups are short and few. Long queries are dropped and each guest gets a modest rate. The hotspot sends guests' DNS to its own
 *             proxy on port 64872, so both 53 and 64872 are matched (matching 53 alone never sees a redirected query).
 *   icmp      echo to the router itself: small and few, so an ICMP tunnel has nothing to ride.
 *   ipv6      the hotspot only polices IPv4: an IPv6 address on the guest network would walk straight past the paywall.
 *   sni       the walled garden lets guests reach a few names. Many of those names share addresses with the whole internet (Cloudflare), so a
 *             tunnel app can ask for any other site on the same address. Guests before login may then only open 443 connections whose TLS
 *             name is one of the allowed ones; QUIC and any other port to those addresses are closed.
 *   vpnPorts  the usual VPN and proxy ports and protocols, closed for guests (a VPN over 443 cannot be told apart and is not stopped).
 */
export function antiTunnelRules({ subnet, bridge, hosts = [], options = {} }) {
  const o = { ...ANTI_TUNNEL_DEFAULTS, ...options };
  const filter = []; const mangle = []; const ipv6 = [];
  const add = (label, fields, ignore = []) => filter.push({ label: `${AT} ${label}`, fields, ignore });
  const src = `=src-address=${subnet}`;
  if (o.dns) {
    add('DNS long queries', ['=chain=input', '=protocol=udp', '=dst-port=53,64872', src, '=packet-size=221-65535', '=action=drop']);
    add('DNS over TCP few connections', ['=chain=input', '=protocol=tcp', '=dst-port=53,64872', src, '=connection-limit=30,32', '=action=drop']);
    // per guest address, not for everyone together
    add('DNS per guest rate v1 allow', ['=chain=input', '=protocol=udp', '=dst-port=53,64872', src, '=dst-limit=60,120,src-address/1m', '=action=accept'], ['dst-limit']);
    add('DNS per guest rate v1 drop', ['=chain=input', '=protocol=udp', '=dst-port=53,64872', src, '=action=drop']);
  }
  if (o.icmp) {
    add('ICMP large', ['=chain=input', '=protocol=icmp', src, '=packet-size=129-65535', '=action=drop']);
    add('ICMP a few', ['=chain=input', '=protocol=icmp', src, '=limit=20,40:packet', '=action=accept'], ['limit']);
    add('ICMP the rest', ['=chain=input', '=protocol=icmp', src, '=action=drop']);
  }
  if (o.vpnPorts) {
    add('VPN udp ports', ['=chain=forward', '=protocol=udp', src, '=dst-port=500,1194,1701,4500,51820', '=action=drop']);
    add('VPN tcp ports', ['=chain=forward', '=protocol=tcp', src, '=dst-port=1080,1194,1723,8388,9001,9030', '=action=drop']);
    add('VPN GRE', ['=chain=forward', '=protocol=gre', src, '=action=drop']);
    add('VPN IPsec ESP', ['=chain=forward', '=protocol=ipsec-esp', src, '=action=drop']);
  }
  if (o.sni && hosts.length) {
    for (const h of [...new Set(hosts.map((x) => String(x).trim().toLowerCase()).filter(Boolean))].slice(0, 40)) {
      mangle.push({ label: `${AT} SNI ok ${h}`, ignore: [],
        fields: ['=chain=prerouting', '=protocol=tcp', '=dst-port=443', src, '=hotspot=!auth', `=tls-host=${h}`, '=action=mark-connection', '=new-connection-mark=ispSniOk', '=passthrough=no'] });
    }
    add('SNI only allowed names on 443', ['=chain=forward', '=protocol=tcp', '=dst-port=443', src, '=hotspot=!auth', '=connection-mark=!ispSniOk', '=tcp-flags=psh', '=action=drop']);
    add('SNI no other tcp ports', ['=chain=forward', '=protocol=tcp', '=dst-port=!443', src, '=hotspot=!auth', '=action=drop']);
    add('SNI no udp (QUIC)', ['=chain=forward', '=protocol=udp', src, '=hotspot=!auth', '=action=drop']);
  }
  if (o.ipv6 && bridge) ipv6.push({ label: `${AT} IPv6 closed for guests`, ignore: [], fields: ['=chain=forward', `=in-interface=${bridge}`, '=action=drop'] });
  return { filter, mangle, ipv6 };
}

/**
 * Bring one firewall table's anti-tunnel rules to exactly the wanted list: missing ones added at the top (so they run before the rules a
 * router normally has), changed ones fixed, ones no longer wanted removed. Only rules carrying our own label are ever touched.
 * `ignore` names a field that RouterOS prints in another form than it is written in, so comparing it would rewrite the rule on every refresh.
 */
export async function syncAntiTunnelTable(conn, path, wanted) {
  const out = { added: 0, updated: 0, removed: 0, moved: 0 };
  let rows = await conn.write(`${path}/print`, []);
  const mine = rows.filter((r) => isManaged(r) && String(r.comment ?? '').startsWith(AT));
  const have = new Map();
  for (const r of mine) {
    if (have.has(r.comment)) { await conn.write(`${path}/remove`, [`=.id=${idOf(r)}`]); out.removed += 1; continue; }
    have.set(r.comment, r);
  }
  const keep = new Set();
  for (const w of wanted) keep.add(managed(w.label));
  for (const r of mine) {
    if (!keep.has(r.comment) && have.get(r.comment) === r) {
      await conn.write(`${path}/remove`, [`=.id=${idOf(r)}`]);
      out.removed += 1;
    }
  }
  // Make or fix each rule (wherever it lands; the order is set below).
  for (const w of wanted) {
    const comment = managed(w.label);
    const fields = [...w.fields, `=comment=${comment}`];
    const existing = have.get(comment);
    if (existing) {
      const compare = fields.filter((f) => !(w.ignore ?? []).some((k) => f.startsWith(`=${k}=`)));
      if (!unchanged(existing, compare)) {
        await conn.write(`${path}/set`, [`=.id=${idOf(existing)}`, ...fields]);
        out.updated += 1;
      }
    } else {
      await conn.write(`${path}/add`, fields);
      out.added += 1;
    }
  }
  // The ORDER matters, and a wrong one is worse than no rules: "accept what is within the rate" must come before "drop the rest", or the drop matches
  // everything and guests cannot resolve a single name. A position given when adding was ignored by the router (the rules came out reversed), so
  // they are placed by explicit moves, to the top of the chain in the order of the list, and then read back: if the order cannot be confirmed the
  // rules are not left behind (the caller removes them).
  const comments = wanted.map((w) => managed(w.label));
  if (comments.length) {
    rows = await conn.write(`${path}/print`, []);
    const topNow = () => rows.slice(0, comments.length).map((r) => r.comment);
    if (JSON.stringify(topNow()) !== JSON.stringify(comments)) {
      const byComment = new Map(rows.filter((r) => isManaged(r) && comments.includes(r.comment)).map((r) => [r.comment, r]));
      let dest = idOf(rows[0]);
      for (const c of [...comments].reverse()) {
        const row = byComment.get(c);
        if (!row) continue;
        if (idOf(row) !== dest) {
          await conn.write(`${path}/move`, [`=numbers=${idOf(row)}`, `=destination=${dest}`]);
          out.moved += 1;
        }
        dest = idOf(row);
      }
      rows = await conn.write(`${path}/print`, []);
      if (JSON.stringify(topNow()) !== JSON.stringify(comments)) {
        throw new Error('the rules could not be put in order at the top of the chain');
      }
    }
  }
  return out;
}

/** Apply the anti-tunnel rules for a hotspot network. Never leaves a half-built SNI check behind: the name marks go in first and the rule that depends on them is dropped if they cannot. */
export async function applyAntiTunnel(conn, { subnet, bridge, hosts = [], options = {} }) {
  const want = antiTunnelRules({ subnet, bridge, hosts, options });
  const total = { added: 0, updated: 0, removed: 0, notes: [] };
  const sum = (r) => { total.added += r.added; total.updated += r.updated; total.removed += r.removed; };
  try {
    sum(await syncAntiTunnelTable(conn, '/ip/firewall/mangle', want.mangle));
  } catch (e) {
    // This RouterOS cannot match the TLS name: do not build the rule that drops everything not marked.
    total.notes.push(`SNI checking skipped: this router did not accept it (${e.message})`);
    want.filter = want.filter.filter((r) => !r.label.includes('SNI'));
    await syncAntiTunnelTable(conn, '/ip/firewall/mangle', []).catch(() => {});
  }
  try {
    sum(await syncAntiTunnelTable(conn, '/ip/firewall/filter', want.filter));
  } catch (e) {
    await syncAntiTunnelTable(conn, '/ip/firewall/filter', []).catch(() => {});
    throw new Error(`${e.message}; the protection rules were removed again so guests are not affected`);
  }
  try {
    sum(await syncAntiTunnelTable(conn, '/ipv6/firewall/filter', want.ipv6));
  } catch (e) {
    await syncAntiTunnelTable(conn, '/ipv6/firewall/filter', []).catch(() => {});
    if (want.ipv6.length) total.notes.push(/order/.test(String(e.message)) ? 'The IPv6 rule could not be put in order, so it was removed again' : 'IPv6 is not installed on this router, so there is nothing to close');
  }
  return total;
}

// ── closing the router's own management doors ──────────────────────────────────

const MGMT_LOCK = ['api', 'api-ssl', 'winbox', 'ssh'];
const MGMT_OFF = ['telnet', 'ftp', 'www', 'www-ssl'];

/** What the router's management services are now, and what they would become. Changes nothing. */
export async function managementPlan(conn, { allow }) {
  const services = await conn.write('/ip/service/print', []);
  const addrs = allow.join(',');
  return services.filter((s) => MGMT_LOCK.includes(s.name) || MGMT_OFF.includes(s.name)).map((s) => {
    const lock = MGMT_LOCK.includes(s.name);
    return {
      name: s.name, port: s.port, id: idOf(s),
      wasDisabled: String(s.disabled) === 'true', wasAddress: String(s.address ?? ''),
      // A service that is switched off stays off: locking never turns one on. The ones nobody needs are switched off.
      willDisable: lock ? String(s.disabled) === 'true' : true, willAddress: lock ? addrs : '',
      changes: lock ? String(s.address ?? '') !== addrs : String(s.disabled) !== 'true',
    };
  });
}

/**
 * Restrict who may reach the router's management services (API, Winbox, SSH) to the tunnel and the owner's own addresses, and switch off
 * the ones nobody needs (telnet, ftp, the web pages). A scheduler on the router undoes all of it after a few minutes unless billing
 * reconnects through the new rules and cancels it, so a mistake in the address list cannot lock anyone out.
 */
export async function lockManagement(conn, { allow, revertMinutes = 5 }) {
  const plan = await managementPlan(conn, { allow });
  const restore = plan.map((p) => `/ip service set [find name=${p.name}] address="${p.wasAddress}" disabled=${p.wasDisabled ? 'yes' : 'no'}`).join('; ');
  const clock = (await conn.write('/system/clock/print', []))[0] ?? {};
  const [hh, mm, ss] = String(clock.time ?? '00:00:00').split(':').map((x) => Number(x) || 0);
  const at = ((hh * 3600 + mm * 60 + ss + revertMinutes * 60) % 86400);
  const hhmmss = [Math.floor(at / 3600), Math.floor((at % 3600) / 60), at % 60].map((x) => String(x).padStart(2, '0')).join(':');
  for (const old of await conn.write('/system/scheduler/print', ['?name=ispMgmtRevert'])) {
    await conn.write('/system/scheduler/remove', [`=.id=${idOf(old)}`]).catch(() => {});
  }
  await cmd(conn, 'safety revert', '/system/scheduler/add', [
    '=name=ispMgmtRevert', `=start-time=${hhmmss}`, '=interval=1d', '=policy=read,write,policy,test',
    `=on-event=${restore}; /system scheduler remove [find name=ispMgmtRevert]`,
    `=comment=${managed('undoes the management lock unless billing confirms it')}`,
  ]);
  for (const p of plan) {
    if (!p.changes) continue;
    await cmd(conn, `lock ${p.name}`, '/ip/service/set', [`=.id=${p.id}`, `=address=${p.willAddress}`, `=disabled=${p.willDisable ? 'yes' : 'no'}`]);
  }
  return { plan, revertAt: hhmmss };
}

/** Billing got back in through the new rules: the safety revert is no longer wanted. */
export async function confirmManagementLock(conn) {
  for (const old of await conn.write('/system/scheduler/print', ['?name=ispMgmtRevert'])) {
    await conn.write('/system/scheduler/remove', [`=.id=${idOf(old)}`]);
  }
}

/**
 * Remove the per-customer PPP profiles (SiPLMT_US_<user>) that nobody should be on. keep(user) says which to leave.
 * One that a live session is using is refused by the router and left for the next run. Returns what happened.
 */
export async function removeCustomerProfiles(conn, keep = () => false) {
  const rows = await conn.write('/ppp/profile/print', ['=.proplist=.id,name']);
  const out = { found: 0, removed: 0, refused: 0, firstError: null };
  for (const p of rows) {
    if (typeof p.name !== 'string' || !p.name.startsWith(SUB_QUEUE_PREFIX)) continue;
    if (keep(p.name.slice(SUB_QUEUE_PREFIX.length))) continue;
    out.found += 1;
    try {
      await conn.write('/ppp/profile/remove', [`=.id=${idOf(p)}`]);
      out.removed += 1;
    } catch (e) {
      out.refused += 1;
      out.firstError ??= `${p.name}: ${e.message}`;
    }
  }
  return out;
}
