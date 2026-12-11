# =====================================================================================================
# Two uplinks working together on a MikroTik (RouterOS 7 only): load sharing by line speed + failover.
# Keeps PPPoE and hotspot working, including the hotspot login page popping up.
#
# Before pasting:  /ping 1.0.0.1 count=5   (and /ping 8.8.4.4 count=5 once uplink 2 is plugged in)
# Paste the whole block, including the outer { }. For a router that already has it, paste UNDO first.
# Change only the lines marked (1) to (6). (7) is in the UNDO block at the bottom.
# The app can also do this for you: Routers -> the router -> Internet links.
# =====================================================================================================
{
# ======================= SETTINGS: change (1) to (6) for each router =======================
:local wan1If "CSN_WAN_259"         ;# (1) CHANGE: uplink 1 interface (the faster ISP)
:local wan1Gw "102.203.84.231"      ;# (2) CHANGE: uplink 1 gateway IP (or PPPoE interface name, e.g. "pppoe-out1")
:local wan2If "ether1"              ;# (3) CHANGE: uplink 2 interface (the second ISP)
:local wan2Gw "192.168.1.1"         ;# (4) CHANGE: uplink 2 gateway IP (or PPPoE interface name)
:local wan1Share 3                  ;# (5) CHANGE: uplink 1 share (1 Gbps + 300 Mbps -> 3 and 1; equal lines -> 1 and 1)
:local wan2Share 1                  ;# (6) CHANGE: uplink 2 share
:local probe1 "1.0.0.1"             ;#     leave: test address pinged through uplink 1
:local probe2 "8.8.4.4"             ;#     leave: test address pinged through uplink 2
# ===========================================================================================

# 1. Uplink list, and the private ranges that are never load-balanced (customers, LANs, management tunnels)
/interface list add name=UPLINKS comment="dualwan"
/interface list member add list=UPLINKS interface=$wan1If comment="dualwan"
/interface list member add list=UPLINKS interface=$wan2If comment="dualwan"
:foreach net in={"10.0.0.0/8";"172.16.0.0/12";"192.168.0.0/16";"100.64.0.0/10"} do={
  /ip firewall address-list add list=dualwan-local address=$net comment="dualwan"
}

# 2. One routing table per uplink
/routing table add name=to-wan1 fib comment="dualwan"
/routing table add name=to-wan2 fib comment="dualwan"

# 3. Routes: test addresses pinned to their line; each table prefers its own uplink and falls back to the other
/ip route add dst-address=($probe1 . "/32") gateway=$wan1Gw comment="dualwan probe WAN1"
/ip route add dst-address=($probe2 . "/32") gateway=$wan2Gw comment="dualwan probe WAN2"
/ip route add dst-address=0.0.0.0/0 gateway=$wan1Gw distance=1 comment="dualwan WAN1 default"
/ip route add dst-address=0.0.0.0/0 gateway=$wan2Gw distance=2 comment="dualwan WAN2 default"
/ip route add dst-address=0.0.0.0/0 gateway=$wan1Gw routing-table=to-wan1 distance=1 comment="dualwan WAN1 default"
/ip route add dst-address=0.0.0.0/0 gateway=$wan2Gw routing-table=to-wan1 distance=2 comment="dualwan WAN2 default"
/ip route add dst-address=0.0.0.0/0 gateway=$wan2Gw routing-table=to-wan2 distance=1 comment="dualwan WAN2 default"
/ip route add dst-address=0.0.0.0/0 gateway=$wan1Gw routing-table=to-wan2 distance=2 comment="dualwan WAN1 default"

# 3b. FIX: private destinations (the router itself, hotspot, PPPoE, LANs) always use the main table,
#     so hotspot DNS and the router's answers to customers are never pushed out of an uplink
:foreach net in={"10.0.0.0/8";"172.16.0.0/12";"192.168.0.0/16";"100.64.0.0/10"} do={
  /routing rule add dst-address=$net action=lookup table=main comment="dualwan local first"
}

# 4. Remove the old default routes (the new ones above are already active) and stop DHCP adding its own
/ip route remove [find where dst-address=0.0.0.0/0 && routing-table=main && static && !(comment~"dualwan")]
/ip dhcp-client set [find where interface=$wan1If] add-default-route=no
/ip dhcp-client set [find where interface=$wan2If] add-default-route=no

# 5. Mangle, in this order
# 5a. FIX: hotspot phones not logged in yet are left alone (as before dual-WAN), so the login page pops up
/ip firewall mangle add chain=prerouting hotspot=from-client,!auth action=accept comment="dualwan skip hotspot login"
# 5b. Replies leave by the line they came in on
/ip firewall mangle add chain=prerouting in-interface=$wan1If connection-state=new connection-mark=no-mark action=mark-connection new-connection-mark=WAN1_conn passthrough=yes comment="dualwan in WAN1"
/ip firewall mangle add chain=prerouting in-interface=$wan2If connection-state=new connection-mark=no-mark action=mark-connection new-connection-mark=WAN2_conn passthrough=yes comment="dualwan in WAN2"
# 5c. New customer connections split by share and stay on their line
:local total ($wan1Share + $wan2Share)
:for i from=0 to=($total - 1) do={
  :local mark "WAN2_conn"
  :if ($i < $wan1Share) do={ :set mark "WAN1_conn" }
  /ip firewall mangle add chain=prerouting in-interface-list=!UPLINKS dst-address-list=!dualwan-local dst-address-type=!local connection-state=new connection-mark=no-mark per-connection-classifier=("both-addresses:" . $total . "/" . $i) action=mark-connection new-connection-mark=$mark passthrough=yes comment=("dualwan PCC " . $mark)
}
# 5d. Every packet of a marked connection uses its line
/ip firewall mangle add chain=prerouting in-interface-list=!UPLINKS dst-address-list=!dualwan-local connection-mark=WAN1_conn action=mark-routing new-routing-mark=to-wan1 passthrough=no comment="dualwan route WAN1"
/ip firewall mangle add chain=prerouting in-interface-list=!UPLINKS dst-address-list=!dualwan-local connection-mark=WAN2_conn action=mark-routing new-routing-mark=to-wan2 passthrough=no comment="dualwan route WAN2"
/ip firewall mangle add chain=output connection-mark=WAN1_conn dst-address-list=!dualwan-local action=mark-routing new-routing-mark=to-wan1 passthrough=no comment="dualwan out WAN1"
/ip firewall mangle add chain=output connection-mark=WAN2_conn dst-address-list=!dualwan-local action=mark-routing new-routing-mark=to-wan2 passthrough=no comment="dualwan out WAN2"

# 6. NAT on both uplinks (an existing NAT rule for a line keeps working; these are a safety net)
/ip firewall nat add chain=srcnat out-interface=$wan1If action=masquerade comment="dualwan NAT WAN1"
/ip firewall nat add chain=srcnat out-interface=$wan2If action=masquerade comment="dualwan NAT WAN2"

# 7. FastTrack skips the mangle rules, so it is switched off (not deleted)
/ip firewall filter disable [find where action=fasttrack-connection]

# 8. Failover: ping each test address every 10 s through its own line; switch that line's routes off/on with it
/tool netwatch add host=$probe1 type=icmp interval=10s timeout=2s comment="dualwan watch WAN1" down-script="/ip route disable [find where comment=\"dualwan WAN1 default\"]" up-script="/ip route enable [find where comment=\"dualwan WAN1 default\"]"
/tool netwatch add host=$probe2 type=icmp interval=10s timeout=2s comment="dualwan watch WAN2" down-script="/ip route disable [find where comment=\"dualwan WAN2 default\"]" up-script="/ip route enable [find where comment=\"dualwan WAN2 default\"]"

:put "dualwan installed: $wan1If ($wan1Share) + $wan2If ($wan2Share)"
}

# =====================================================================================================
# CHECK afterwards
#   /ip route print where dst-address=0.0.0.0/0 && routing-table=main     -> two "dualwan" defaults, no "+"
#   /routing rule print                                                    -> four "dualwan local first"
#   /ip firewall mangle print where comment~"dualwan"                      -> "skip hotspot login" first
#   /tool netwatch print                                                   -> both "up"
#   /ip firewall connection print count-only where connection-mark=WAN1_conn
#   /ip firewall connection print count-only where connection-mark=WAN2_conn
# Hotspot test: forget the WiFi on a phone, reconnect -> login page pops up.
# =====================================================================================================

# =====================================================================================================
# UNDO (change (7) only)
# =====================================================================================================
{
:local wan1Gw "102.203.84.231"      ;# (7) CHANGE: same value as (2) (this router's uplink 1 gateway)
/tool netwatch remove [find where comment~"dualwan"]
/ip firewall mangle remove [find where comment~"dualwan"]
/ip firewall nat remove [find where comment~"dualwan"]
/ip firewall address-list remove [find where comment~"dualwan"]
/ip firewall filter enable [find where action=fasttrack-connection]
/ip route add dst-address=0.0.0.0/0 gateway=$wan1Gw distance=1
/ip route remove [find where comment~"dualwan"]
/routing rule remove [find where comment~"dualwan"]
/routing table remove [find where comment~"dualwan"]
/interface list member remove [find where comment~"dualwan"]
/interface list remove [find where comment~"dualwan"]
}
