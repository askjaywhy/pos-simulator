"""POS Lab Card Servicing SOAP service (SOAP 1.1, document/literal). Python standard library only.

Endpoints
  GET  /soap/CardServicing?wsdl   WSDL (import this into SoapUI)
  POST /soap/CardServicing        SOAP requests
  GET  /health                    JSON health check

Operations: PackIsoMessage, UnpackIsoMessage, AuthorizeIso (via the POS simulator),
CardInquiry and BlockCard (via the risk service).
"""

import json
import os
import re
import time
import urllib.error
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from xml.sax.saxutils import escape

from iso8583 import FIELDS, IsoError, mask_pan, pack, unpack

PORT = int(os.environ.get("PORT", "3003"))
POS_API = os.environ.get("POS_API", "http://host.docker.internal:3001/api").rstrip("/")
RISK_API = os.environ.get("RISK_API", "http://risk-service:3002/api").rstrip("/")
PATH = "/soap/CardServicing"
MAX_BODY = 1_000_000

SOAP11 = "http://schemas.xmlsoap.org/soap/envelope/"
SOAP12 = "http://www.w3.org/2003/05/soap-envelope"
TNS = "urn:poslab:cardservicing:v1"
WSDL = open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "CardServicing.wsdl"), encoding="utf-8").read()


# ---------- errors ----------

class Fault(Exception):
    """A SOAP fault. side is 'Client' (bad request) or 'Server' (our or a downstream failure)."""

    def __init__(self, side, code, message, field=None):
        super().__init__(message)
        self.side, self.code, self.message, self.field = side, code, message, field


def client_fault(code, message, field=None):
    return Fault("Client", code, message, field)


# ---------- XML helpers ----------

def q(name):
    return f"{{{TNS}}}{name}"


def text(parent, name, required=True):
    el = parent.find(q(name))
    if el is None:
        if required:
            raise client_fault("INVALID_REQUEST", f"missing required element <{name}>")
        return None
    return el.text or ""


def x(tag, value):
    """Serialize one simple element in the service namespace."""
    return f"<cs:{tag}>{escape(str(value))}</cs:{tag}>"


def envelope(body):
    return (
        '<?xml version="1.0" encoding="UTF-8"?>'
        f'<soapenv:Envelope xmlns:soapenv="{SOAP11}" xmlns:cs="{TNS}">'
        f"<soapenv:Body>{body}</soapenv:Body></soapenv:Envelope>"
    )


def fault_envelope(f):
    field = x("Field", f.field) if f.field is not None else ""
    faultcode = "soapenv:VersionMismatch" if f.code == "SOAP_VERSION_MISMATCH" else f"soapenv:{f.side}"
    return envelope(
        "<soapenv:Fault>"
        f"<faultcode>{faultcode}</faultcode>"
        f"<faultstring>{escape(f.message)}</faultstring>"
        f"<detail><cs:ServiceFault>{x('ErrorCode', f.code)}{x('Message', f.message)}{field}</cs:ServiceFault></detail>"
        "</soapenv:Fault>"
    )


def parse_request(raw):
    """Return (operation_name, operation_element) from a SOAP 1.1 envelope."""
    if b"<!DOCTYPE" in raw or b"<!ENTITY" in raw:
        raise client_fault("XML_DTD_NOT_ALLOWED", "DOCTYPE/ENTITY declarations are not allowed (XXE protection)")
    try:
        root = ET.fromstring(raw)
    except ET.ParseError as e:
        raise client_fault("XML_MALFORMED", f"request is not well-formed XML: {e}")
    if root.tag == f"{{{SOAP12}}}Envelope":
        raise client_fault("SOAP_VERSION_MISMATCH", "this service speaks SOAP 1.1; received a SOAP 1.2 envelope")
    if root.tag != f"{{{SOAP11}}}Envelope":
        raise client_fault("INVALID_REQUEST", "root element must be a SOAP 1.1 Envelope")
    body = root.find(f"{{{SOAP11}}}Body")
    if body is None or len(body) == 0:
        raise client_fault("INVALID_REQUEST", "SOAP Body is missing or empty")
    op = body[0]
    if not op.tag.startswith(f"{{{TNS}}}"):
        raise client_fault("UNKNOWN_OPERATION", f"operation element must be in namespace {TNS}")
    return op.tag.split("}", 1)[1], op


# ---------- downstream HTTP ----------

def call_json(method, url, body=None):
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(url, data=data, method=method, headers={"Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=10) as r:
            return r.status, json.loads(r.read() or b"{}")
    except urllib.error.HTTPError as e:
        try:
            return e.code, json.loads(e.read() or b"{}")
        except ValueError:
            return e.code, {}
    except (urllib.error.URLError, TimeoutError, ConnectionError) as e:
        raise Fault("Server", "DOWNSTREAM_UNAVAILABLE", f"{url.split('/api')[0]} is not reachable: {getattr(e, 'reason', e)}")


# ---------- operations ----------

def op_pack(el):
    mti = text(el, "Mti")
    fields = {}
    for f in el.findall(q("Field")):
        num = text(f, "Number")
        if not re.fullmatch(r"[0-9]{1,3}", (num or "").strip()):
            raise client_fault("INVALID_REQUEST", f"Field/Number must be an integer, got {num!r}")
        n = int(num)
        if n in fields:
            raise client_fault("ISO_DUPLICATE_FIELD", f"DE{n} appears more than once", n)
        fields[n] = text(f, "Value")
    r = pack(mti, fields)
    return (
        "<cs:PackIsoMessageResponse>"
        f"{x('Packed', r['packed'])}{x('PackedHex', r['hex'])}{x('Bitmap', r['bitmap'])}{x('Length', r['length'])}"
        "</cs:PackIsoMessageResponse>"
    )


def _packed_from(el):
    packed, packed_hex = text(el, "Packed", False), text(el, "PackedHex", False)
    if packed is None and packed_hex is None:
        raise client_fault("INVALID_REQUEST", "provide <Packed> or <PackedHex>")
    if packed is not None:
        return packed
    try:
        return bytes.fromhex(packed_hex.strip()).decode("ascii")
    except (ValueError, UnicodeDecodeError):
        raise client_fault("ISO_INVALID_HEX", "PackedHex is not valid hex-encoded ASCII")


def op_unpack(el):
    u = unpack(_packed_from(el))
    rows = []
    for n, value in sorted(u["fields"].items()):
        name, ftype, fmt, maxlen = FIELDS[n]
        shown = mask_pan(value) if n == 2 else value  # never echo a full PAN
        rows.append(f"<cs:Field>{x('Number', n)}{x('Name', name)}{x('Type', f'{ftype} {fmt} {maxlen}')}{x('Value', shown)}</cs:Field>")
    return f"<cs:UnpackIsoMessageResponse>{x('Mti', u['mti'])}{x('Bitmap', u['bitmap'])}{''.join(rows)}</cs:UnpackIsoMessageResponse>"


def op_authorize(el):
    u = unpack(text(el, "Packed"))
    if u["mti"] != "0100":
        raise client_fault("ISO_UNEXPECTED_MTI", f"AuthorizeIso expects an 0100 authorization request, got {u['mti']}")
    f = u["fields"]
    for required in (2, 4, 14):
        if required not in f:
            raise client_fault("ISO_MISSING_FIELD", f"DE{required} ({FIELDS[required][0]}) is required for authorization", required)

    exp = f[14]  # YYMM
    sim_body = {
        "card_number": f[2],
        "exp_date": f"{exp[2:]}/{exp[:2]}",           # simulator wants MM/YY
        "cvv": "123",                                  # CVV is not carried in ISO 8583; simulator requires one
        "amount": int(f[4]) / 100,                     # DE4 is minor units (cents)
        "merchant_id": (f.get(42) or "").strip() or "SOAP-GATEWAY",
        "description": "AuthorizeIso via SOAP",
    }
    status, sim = call_json("POST", f"{POS_API}/transactions/process", sim_body)
    if status >= 500:
        raise Fault("Server", "DOWNSTREAM_ERROR", f"POS simulator returned HTTP {status}")
    if status != 200:
        raise client_fault("DOWNSTREAM_REJECTED", f"POS simulator rejected the request: {sim.get('error', status)}")

    approved = sim.get("status") == "APPROVED"
    auth6 = (sim.get("auth_code") or "")[-6:] if approved else None
    resp_fields = {2: f[2], 3: f.get(3, "000000"), 4: f[4], 37: re.sub(r"[^A-Za-z0-9]", "", sim["transaction_id"])[:12].upper(),
                   39: sim["response_code"], 49: f.get(49, "840")}
    for echo in (11, 41, 42):
        if echo in f:
            resp_fields[echo] = f[echo]
    if auth6:
        resp_fields[38] = auth6
    r = pack("0110", resp_fields)
    return (
        "<cs:AuthorizeIsoResponse>"
        f"{x('Packed', r['packed'])}{x('Mti', '0110')}{x('ResponseCode', sim['response_code'])}{x('Status', sim['status'])}"
        f"{x('AuthCode', auth6) if auth6 else ''}{x('TransactionId', sim['transaction_id'])}{x('MaskedPan', mask_pan(f[2]))}"
        "</cs:AuthorizeIsoResponse>"
    )


def _last4(el):
    last4 = (text(el, "CardLast4") or "").strip()
    if not re.fullmatch(r"[0-9]{4}", last4):
        raise client_fault("INVALID_REQUEST", f"CardLast4 must be exactly 4 digits, got {last4!r}")
    return last4


def op_inquiry(el):
    last4 = _last4(el)
    masked = f"•••• {last4}"
    s1, blocks = call_json("GET", f"{RISK_API}/cards/blocks?active=true")
    s2, alerts = call_json("GET", f"{RISK_API}/fraud/alerts?" + urllib.parse.urlencode({"status": "OPEN", "card": last4, "limit": 500}))
    s3, disputes = call_json("GET", f"{RISK_API}/disputes?open=true")
    if max(s1, s2, s3) >= 400:
        raise Fault("Server", "DOWNSTREAM_ERROR", "risk service returned an error")
    block = next((b for b in blocks.get("blocks", []) if b.get("card_masked") == masked), None)
    open_disputes = sum(1 for d in disputes.get("disputes", []) if d.get("card_masked") == masked)
    block_xml = ""
    if block:
        block_xml = ("<cs:Block>" + x("BlockId", block["block_id"]) + x("Reason", block["reason"]) +
                     x("Source", block["source"]) + x("BlockedAt", block["created_at"]) + "</cs:Block>")
    return (
        "<cs:CardInquiryResponse>"
        f"{x('CardMasked', masked)}{x('Status', 'BLOCKED' if block else 'ACTIVE')}{block_xml}"
        f"{x('OpenAlerts', len(alerts.get('alerts', [])))}{x('OpenDisputes', open_disputes)}"
        "</cs:CardInquiryResponse>"
    )


def op_block(el):
    last4 = _last4(el)
    reason = (text(el, "Reason") or "").strip()
    if not reason:
        raise client_fault("INVALID_REQUEST", "Reason must not be empty")
    status, b = call_json("POST", f"{RISK_API}/cards/blocks",
                          {"card": last4, "reason": reason, "analyst": (text(el, "Analyst", False) or "soap").strip() or "soap"})
    if status == 409:
        raise client_fault("CARD_ALREADY_BLOCKED", b.get("error", "card already blocked"))
    if status != 201:
        raise Fault("Server" if status >= 500 else "Client", "DOWNSTREAM_REJECTED", b.get("error", f"HTTP {status}"))
    return (
        "<cs:BlockCardResponse>"
        f"{x('BlockId', b['block_id'])}{x('CardMasked', b['card_masked'])}{x('Status', 'BLOCKED')}{x('BlockedAt', b['created_at'])}"
        "</cs:BlockCardResponse>"
    )


OPERATIONS = {
    "PackIsoMessage": op_pack,
    "UnpackIsoMessage": op_unpack,
    "AuthorizeIso": op_authorize,
    "CardInquiry": op_inquiry,
    "BlockCard": op_block,
}


def handle_soap(raw):
    """Returns (http_status, xml_text, operation, outcome)."""
    op_name = "?"
    try:
        op_name, el = parse_request(raw)
        fn = OPERATIONS.get(op_name)
        if fn is None:
            raise client_fault("UNKNOWN_OPERATION", f"unknown operation {op_name}; expected one of {', '.join(OPERATIONS)}")
        return 200, envelope(fn(el)), op_name, "ok"
    except IsoError as e:
        f = client_fault(e.code, e.message, e.field)
    except Fault as e:
        f = e
    except Exception as e:  # unexpected bug: still answer with a well-formed fault
        f = Fault("Server", "INTERNAL_ERROR", f"{type(e).__name__}: {e}")
    return 500, fault_envelope(f), op_name, f.code  # SOAP 1.1 returns faults with HTTP 500


# ---------- HTTP server ----------

class Handler(BaseHTTPRequestHandler):
    server_version = "PosLabSoap/1.0"

    def _send(self, status, body, ctype):
        data = body.encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        url = urllib.parse.urlparse(self.path)
        if url.path == PATH and "wsdl" in {k.lower() for k in urllib.parse.parse_qs(url.query, keep_blank_values=True)}:
            host = self.headers.get("Host", f"localhost:{PORT}")
            return self._send(200, WSDL.replace("{{SERVICE_URL}}", f"http://{host}{PATH}"), "text/xml; charset=utf-8")
        if url.path == "/health":
            return self._send(200, json.dumps({"status": "healthy", "service": "soap-card-servicing"}), "application/json")
        if url.path in ("/", PATH):
            ops = "".join(f"<li>{o}</li>" for o in OPERATIONS)
            return self._send(200, f"<h1>Card Servicing SOAP service</h1><p>WSDL: <a href='{PATH}?wsdl'>{PATH}?wsdl</a></p><ul>{ops}</ul>",
                              "text/html; charset=utf-8")
        self._send(404, "not found", "text/plain")

    def do_POST(self):
        if urllib.parse.urlparse(self.path).path != PATH:
            return self._send(404, "not found", "text/plain")
        length = int(self.headers.get("Content-Length") or 0)
        if length > MAX_BODY:
            return self._send(413, fault_envelope(client_fault("REQUEST_TOO_LARGE", f"request exceeds {MAX_BODY} bytes")),
                              "text/xml; charset=utf-8")
        start = time.time()
        status, body, op, outcome = handle_soap(self.rfile.read(length))
        self._send(status, body, "text/xml; charset=utf-8")
        print(json.dumps({"ts": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "service": "soap-service",
                          "operation": op, "outcome": outcome, "http": status, "ms": round((time.time() - start) * 1000)}), flush=True)

    def log_message(self, *args):  # access log replaced by the JSON line above
        pass


if __name__ == "__main__":
    print(json.dumps({"service": "soap-service", "msg": "listening", "url": f"http://localhost:{PORT}{PATH}?wsdl",
                      "pos_api": POS_API, "risk_api": RISK_API}), flush=True)
    ThreadingHTTPServer(("0.0.0.0", PORT), Handler).serve_forever()
