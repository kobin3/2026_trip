// Packed into the travel games hub. Both values are intentionally empty:
//   SLAVE_JOIN_BASE -> the QR encodes this page's own URL (whatever host the
//                      hub is served from, LAN IP or GitHub Pages).
//   SLAVE_RELAY     -> public https://ntfy.sh carries the WebRTC handshake.
// To run the hub with no internet, serve it with `--relay` from the game repo
// (tools/serve_web.py) and point SLAVE_RELAY at that stub.
window.SLAVE_JOIN_BASE = "";
window.SLAVE_RELAY = "";
